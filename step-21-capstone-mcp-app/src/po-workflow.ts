import {
  WorkflowEntrypoint,
  type WorkflowEvent,
  type WorkflowStep,
} from "cloudflare:workers";
import { deliveryReceivedEvent, poApprovedEvent } from "./events";
import { readPurchaseOrder, receiveDelivery, transitionPurchaseOrder } from "./inventory";
import { emitEvent } from "./outbox";
import { memberRole } from "./roles";
import { tenantForOrganization, type TenantEnvelope } from "./tenant";

/**
 * The purchase-order job: approve, send, wait for the delivery, receive it.
 *
 * Each `step.do` saves its return value, so a crash or a redeploy resumes at
 * the next step instead of starting again. The waits are `step.waitForEvent`:
 * the instance hibernates (no CPU) for days until a manager approves or the
 * delivery arrives.
 *
 * The company comes from the params, which the starting tool filled from the
 * verified tenant. Every consequential step re-reads the person's role from
 * the auth database, because days may have passed since the request.
 */

export const APPROVAL_EVENT = "po-approval";
export const DELIVERY_EVENT = "po-delivery";
export const APPROVAL_TIMEOUT = "7 days";
export const DELIVERY_TIMEOUT = "14 days";

export interface PoWorkflowParams extends TenantEnvelope {
  poId: string;
}

export interface ApprovalPayload extends TenantEnvelope {
  approvedBy: string;
}

export interface DeliveryPayload extends TenantEnvelope {
  receivedBy: string;
}

export class PurchaseOrderWorkflow extends WorkflowEntrypoint<Env, PoWorkflowParams> {
  async run(
    event: Readonly<WorkflowEvent<PoWorkflowParams>>,
    step: WorkflowStep,
  ): Promise<{ poId: string; status: string }> {
    const params = event.payload;
    const poId = params.poId;
    const tenant = await tenantForOrganization(params.orgId, params.userId, "member");

    const requester = await step.do("check the requester is still a member", async () => ({
      role: await memberRole(this.env.AUTH_DB, params.orgId, params.userId),
    }));

    if (!requester.role) {
      await step.do("mark the order cancelled", async () => {
        await transitionPurchaseOrder(tenant, {
          poId,
          from: ["draft", "pending_approval", "approved"],
          to: "cancelled",
        });
        return "cancelled";
      });
      return { poId, status: "cancelled" };
    }

    const order = await step.do("read the order", async () => {
      const detail = await readPurchaseOrder(tenant, poId);
      return { status: detail?.status ?? "missing", total: detail?.total ?? "0" };
    });

    if (order.status === "missing") {
      return { poId, status: "missing" };
    }

    // ---------------------------------------------------------------
    // A large order waits for a manager's approval.
    // ---------------------------------------------------------------
    if (order.status === "pending_approval") {
      let approval: ApprovalPayload | null = null;

      try {
        const received = await step.waitForEvent<ApprovalPayload>(
          "wait for a manager's approval",
          { type: APPROVAL_EVENT, timeout: APPROVAL_TIMEOUT },
        );
        approval = received.payload;
      } catch {
        await step.do("cancel the unapproved order", async () => {
          await transitionPurchaseOrder(tenant, {
            poId,
            from: ["pending_approval"],
            to: "cancelled",
          });
          return "cancelled";
        });
        return { poId, status: "cancelled" };
      }

      const decision = await step.do("re-check who may approve", async () => {
        const role = await memberRole(
          this.env.AUTH_DB,
          params.orgId,
          approval?.approvedBy ?? "",
        );
        return { admin: role === "admin" };
      });

      if (!decision.admin) {
        await step.do("cancel the order with no approver", async () => {
          await transitionPurchaseOrder(tenant, {
            poId,
            from: ["pending_approval"],
            to: "cancelled",
          });
          return "cancelled";
        });
        return { poId, status: "cancelled" };
      }

      const approved = await step.do("approve and send the order", async () => {
        const moved = await transitionPurchaseOrder(tenant, {
          poId,
          from: ["pending_approval"],
          to: "sent",
          approvedBy: approval?.approvedBy,
        });
        return { moved };
      });

      if (approved.moved) {
        await step.do("announce the approval", async () => {
          await emitEvent(
            tenant,
            poApprovedEvent({
              orgId: params.orgId,
              poId,
              total: order.total,
              approvedBy: approval?.approvedBy ?? "",
            }),
          );
          return "announced";
        });
      }
    }

    // A small order was approved when it was created; it is sent here.
    if (order.status === "approved") {
      await step.do("send the approved order", async () => {
        await transitionPurchaseOrder(tenant, {
          poId,
          from: ["approved"],
          to: "sent",
        });
        return "sent";
      });
    }

    // ---------------------------------------------------------------
    // Wait for the delivery, then receive it.
    // ---------------------------------------------------------------
    let delivered: DeliveryPayload | null = null;

    try {
      const received = await step.waitForEvent<DeliveryPayload>(
        "wait for the delivery",
        { type: DELIVERY_EVENT, timeout: DELIVERY_TIMEOUT },
      );
      delivered = received.payload;
    } catch {
      // The order stays sent: a late delivery can still be received with the
      // receive_delivery tool, which re-checks the person like this step does.
      return { poId, status: "awaiting_delivery" };
    }

    const receipt = await step.do("receive the delivery", async () => {
      const role = await memberRole(
        this.env.AUTH_DB,
        params.orgId,
        delivered?.receivedBy ?? "",
      );
      if (!role) {
        return { ok: false as const, reason: "not a member" };
      }

      return receiveDelivery(tenant, poId);
    });

    if (receipt.ok) {
      await step.do("announce the delivery", async () => {
        await emitEvent(
          tenant,
          deliveryReceivedEvent({ orgId: params.orgId, poId, lines: receipt.lines }),
        );
        return "announced";
      });
    }

    return { poId, status: receipt.ok ? "delivered" : "awaiting_delivery" };
  }
}

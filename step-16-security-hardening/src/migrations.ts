/**
 * The rules for migration file names and order, kept apart from the database.
 *
 * Deciding what to run is pure: a list of file names in, a list to run out. It
 * lives here, with no imports, so it can be tested in the Workers runtime with
 * no Postgres anywhere near it. A wrong order is the classic migration bug, and
 * it is worth a test that never touches a database.
 */

/** `0001_flat_sales.sql`: four digits, an underscore, then a lower-case name. */
const FILE_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;

/**
 * The number at the front of a file name, which is what orders it.
 *
 * Four fixed digits means sorting 10 after 2, which plain alphabetical order
 * gets wrong (`0010` sorts before `0002` only by luck of equal length, and
 * `2_` before `10_` does not sort correctly at all).
 */
export function migrationNumber(fileName: string): number {
  const match = FILE_NAME.exec(fileName);

  if (!match) {
    throw new Error(
      `"${fileName}" is not a migration name. Use four digits, an underscore and a lower-case name, for example 0003_add_orders.sql.`,
    );
  }

  return Number(match[1]);
}

/**
 * The files to apply, in order, leaving out what has already run.
 *
 * Throws on two files sharing a number, because then "the order" depends on
 * which one a particular machine happened to read first, and two databases can
 * end up with different schemas from the same set of files.
 */
export function planMigrations(
  fileNames: readonly string[],
  applied: Iterable<string>,
): string[] {
  const appliedVersions = new Set(applied);

  const numbered = fileNames.map((fileName) => ({
    fileName,
    number: migrationNumber(fileName),
  }));

  numbered.sort((a, b) => a.number - b.number);

  for (let index = 1; index < numbered.length; index += 1) {
    const previous = numbered[index - 1];
    const current = numbered[index];

    if (previous && current && previous.number === current.number) {
      throw new Error(
        `"${previous.fileName}" and "${current.fileName}" share the number ${current.number}. Give each migration its own number.`,
      );
    }
  }

  return numbered
    .filter(({ fileName }) => !appliedVersions.has(fileName))
    .map(({ fileName }) => fileName);
}

/**
 * The versions recorded in the database that no file matches any more.
 *
 * Not an error: a file can be renamed while a database still remembers the old
 * name. Reporting it is what stops "why is this table here?" hours later.
 */
export function orphanedVersions(
  fileNames: readonly string[],
  applied: Iterable<string>,
): string[] {
  const known = new Set(fileNames);
  return [...applied].filter((version) => !known.has(version)).sort();
}

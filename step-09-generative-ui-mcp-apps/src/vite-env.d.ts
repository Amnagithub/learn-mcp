// Vite turns `?raw` imports into the file's text at build time. This lets the
// Worker serve the built widget HTML without reading the filesystem at runtime.
declare module "*?raw" {
  const text: string;
  export default text;
}

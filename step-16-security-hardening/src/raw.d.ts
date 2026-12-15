/** Vite inlines a file imported with `?raw` as a string. */
declare module "*?raw" {
  const content: string;
  export default content;
}

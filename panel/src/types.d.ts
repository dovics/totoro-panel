// Build-time text imports (Bun bundles these into the compiled binary).
declare module "*.sh" {
  const content: string;
  export default content;
}

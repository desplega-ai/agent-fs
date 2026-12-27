declare module "virtual:docs-content" {
  const docs: Record<string, { html: string; toc: string }>
  export default docs
}

declare module "virtual:landing-diagrams" {
  const diagrams: Record<string, string>
  export default diagrams
}

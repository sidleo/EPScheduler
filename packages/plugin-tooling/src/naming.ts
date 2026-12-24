/** Release artifact name for a plugin package: `@acme/foo` 1.2.3 → `acme-foo-1.2.3.tgz`. */
export function tarballFileName(name: string, version: string): string {
  const base = name.replace(/^@/, '').replace(/\//g, '-')
  return `${base}-${version}.tgz`
}

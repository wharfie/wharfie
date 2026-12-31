// Map the generated module to empty text so the SEA source map never
// repeats the compressed executable. This exact directive is self-contained.
const map = {
  version: 3,
  sources: ['program'],
  sourcesContent: [''],
  names: [],
  mappings: 'A',
};
export const NATIVE_PROGRAM_SOURCE_MAP = `//# sourceMappingURL=data:application/json;base64,${Buffer.from(
  JSON.stringify(map),
).toString('base64')}\n`;

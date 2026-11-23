import { sealCatalog } from '../modules/compilation/infrastructure/typst-catalog';
async function main() {
  if (process.argv.length !== 3) throw new Error('Pass one new catalog directory');
  const result = await sealCatalog(process.argv[2]!);
  console.log(JSON.stringify({ sha256: result.sha256, files: result.files.length }, null, 2));
}
void main().catch(() => {
  process.stderr.write(
    'Catalog seal failed; check paths, sizes, symlinks and absence of an existing manifest\n',
  );
  process.exitCode = 1;
});

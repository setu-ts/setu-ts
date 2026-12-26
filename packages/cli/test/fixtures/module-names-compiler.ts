/** Type-checks generated modules in one compiler run, without coverage instrumentation. */
import ts from 'typescript';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import type { GeneratedFile } from '../../src/utils/file-writer.ts';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
// Inside the example application, so `react-router`, `react` and `zod` resolve
// from its installed packages and `~/*` is the template's own code.
const app = `${root}apps/full-stack`;
const project = `${app}/.module-names`;
const input = JSON.parse(readFileSync(0, 'utf8')) as readonly GeneratedFile[];
const files = new Map(input.map((file) => [`${project}/${file.path}`, file.contents]));
const config = ts.readConfigFile(`${app}/tsconfig.json`, ts.sys.readFile);
const base = ts.parseJsonConfigFileContent(config.config, ts.sys, app).options;
const options: ts.CompilerOptions = {
  ...base,
  noEmit: true,
  composite: false,
  incremental: false,
  paths: { ...base.paths, '~/*': [`${app}/app/*`], '~kernel/*': [`${project}/src/*`] },
  types: ['node', `${root}packages/runtime/node_modules/@types/deno`],
};
const host = ts.createCompilerHost(options);
const readFile = host.readFile.bind(host);
const fileExists = host.fileExists.bind(host);
const directoryExists = host.directoryExists!.bind(host);
const getSourceFile = host.getSourceFile.bind(host);
host.readFile = (path) => files.get(path) ?? readFile(path);
host.fileExists = (path) => files.has(path) || fileExists(path);
host.directoryExists = (path) => path.startsWith(project) || directoryExists(path);
host.getSourceFile = (path, language, onError, fresh) => {
  const virtual = files.get(path);
  return virtual === undefined
    ? getSourceFile(path, language, onError, fresh)
    : ts.createSourceFile(path, virtual, language);
};
const program = ts.createProgram([...files.keys()], options, host);
const found = [...files.keys()].flatMap((path) => {
  const source = program.getSourceFile(path)!;
  return [
    ...program.getSyntacticDiagnostics(source),
    ...program.getSemanticDiagnostics(source),
  ].map((item) => ({
    path: path.slice(project.length + 1),
    code: item.code,
    message: ts.flattenDiagnosticMessageText(item.messageText, '\n'),
  }));
});
console.log(JSON.stringify(found));

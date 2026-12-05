/**
 * Run the parser in tests with its data from plain callbacks, so a test can count the batches
 * the parser asks for or serve pages from memory.
 */
import { Effect } from 'effect';
import type { FileInfo } from '../../src/wiki/media';
import * as Parser from '../../src/wiki/parser';
import * as Preprocessor from '../../src/wiki/preprocessor';
import { emptyRenderData, RenderData, type RenderDataShape } from '../../src/wiki/renderdata';
import type { Title } from '../../src/wiki/title';

export interface TestData {
  fetchTemplates?: (titles: Title[]) => Promise<Map<string, Preprocessor.TemplateSource | null>>;
  linkExists?: (titles: Title[]) => Promise<Set<string>>;
  fileInfo?: (names: string[]) => Promise<Map<string, FileInfo>>;
}

export function testRenderData({ fetchTemplates, linkExists, fileInfo }: TestData): RenderDataShape {
  return {
    templates: (titles) => (fetchTemplates ? Effect.promise(() => fetchTemplates([...titles])) : emptyRenderData.templates(titles)),
    exists: (titles) => (linkExists ? Effect.promise(() => linkExists([...titles])) : emptyRenderData.exists(titles)),
    files: (names) => (fileInfo ? Effect.promise(() => fileInfo([...names])) : emptyRenderData.files(names)),
  };
}

const run = <A>(effect: Effect.Effect<A, unknown, RenderData>, data: TestData) =>
  Effect.runPromise(Effect.provideService(effect, RenderData, testRenderData(data)));

export const parse = (text: string, opts: Parser.ParseOptions & TestData) => run(Parser.parse(text, opts), opts);

export const substituteTemplates = (text: string, opts: Preprocessor.PreprocessOptions & TestData) => run(Preprocessor.substituteTemplates(text, opts), opts);

// extractor.ts
// ----------------------------------------------------------------------------
// Parse a single TS/JS/TSX/JSX file with tree-sitter and return its top-level
// structure: the symbols it DECLARES and the modules it IMPORTS.
//
// This is deliberately error-tolerant: tree-sitter produces a (possibly partial)
// tree even for files that don't fully parse, so a half-typed edit still yields
// the best-effort symbol/import set. We re-parse the WHOLE file every time (v0);
// no incremental editing.
//
// Output contract (consumed by graph.ts):
//   parseSource(path, source) -> {
//     symbols: [{ name, kind }],            // top-level declarations
//     imports: [{ raw, resolved, external }] // import targets, resolved to rel paths
//   }
//
// `resolved` is the import target expressed the same way nodeKeys are: a project-
// relative-ish path WITHOUT extension for local files (so 'src/a' matches a file
// whose nodeKey is 'src/a.ts'); for bare/external packages `external` is true and
// `resolved` is the package name (e.g. 'react', '@scope/pkg').
// ----------------------------------------------------------------------------

import path from 'node:path';
import Parser from 'tree-sitter';
// tree-sitter-typescript exports two grammars: `typescript` and `tsx`.
import TS from 'tree-sitter-typescript';

const { typescript: TypeScript, tsx: TSX } = TS as unknown as {
  typescript: any;
  tsx: any;
};

export type SymbolKind =
  | 'function'
  | 'class'
  | 'interface'
  | 'type'
  | 'enum'
  | 'const'
  | 'variable'
  | 'component';

export interface ExtractedSymbol {
  name: string;
  kind: SymbolKind;
}

export interface ExtractedImport {
  raw: string; // exactly as written in source, e.g. './foo', 'react'
  resolved: string; // local: project-style path w/o ext; external: package name
  external: boolean; // true for bare specifiers (npm packages, node: builtins)
}

export interface ParsedFile {
  path: string;
  symbols: ExtractedSymbol[];
  imports: ExtractedImport[];
  ok: boolean; // false if tree-sitter flagged errors anywhere in the tree
}

// A small per-grammar parser cache so we don't rebuild parsers every call.
const parserCache = new Map<any, Parser>();
function parserFor(lang: any): Parser {
  let p = parserCache.get(lang);
  if (!p) {
    p = new Parser();
    p.setLanguage(lang);
    parserCache.set(lang, p);
  }
  return p;
}

export function grammarForPath(filePath: string): any {
  const ext = path.extname(filePath).toLowerCase();
  // .tsx/.jsx need the JSX-aware grammar; .ts/.js/.mjs/.cjs use the plain one.
  if (ext === '.tsx' || ext === '.jsx') return TSX;
  return TypeScript;
}

/** True for files we know how to parse. */
export function isParseable(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  return ['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs'].includes(ext);
}

/**
 * Parse a TS/JS source string. Never throws — on a hard failure it returns an
 * empty (ok:false) result so callers can treat it as "file currently has no
 * extractable structure".
 */
export function parseSource(filePath: string, source: string): ParsedFile {
  try {
    const lang = grammarForPath(filePath);
    const parser = parserFor(lang);
    const tree = parser.parse(source ?? '');
    const root = tree.rootNode;

    const symbols: ExtractedSymbol[] = [];
    const imports: ExtractedImport[] = [];
    const seenSym = new Set<string>();
    const seenImp = new Set<string>();

    for (const child of namedChildren(root)) {
      // Unwrap `export ...` / `export default ...` wrappers to the inner decl.
      const node = unwrapExport(child);
      collectSymbols(node, source, symbols, seenSym);
      collectImport(node, source, filePath, imports, seenImp);
    }

    return {
      path: filePath,
      symbols,
      imports,
      ok: !root.hasError,
    };
  } catch (e) {
    return { path: filePath, symbols: [], imports: [], ok: false };
  }
}

// --- declaration collection -------------------------------------------------

function collectSymbols(
  node: any,
  source: string,
  out: ExtractedSymbol[],
  seen: Set<string>
): void {
  switch (node.type) {
    case 'function_declaration':
    case 'generator_function_declaration': {
      pushSym(out, seen, nameOf(node, source), 'function');
      break;
    }
    case 'class_declaration':
    case 'abstract_class_declaration': {
      pushSym(out, seen, nameOf(node, source), 'class');
      break;
    }
    case 'interface_declaration': {
      pushSym(out, seen, nameOf(node, source), 'interface');
      break;
    }
    case 'type_alias_declaration': {
      pushSym(out, seen, nameOf(node, source), 'type');
      break;
    }
    case 'enum_declaration': {
      pushSym(out, seen, nameOf(node, source), 'enum');
      break;
    }
    case 'lexical_declaration': // const / let
    case 'variable_declaration': {
      // const Foo = () => ...  -> treat arrow/function initializers, and
      // PascalCase JSX-returning consts, as their own symbols.
      const isConst = textOf(node, source).trimStart().startsWith('const');
      for (const decl of node.namedChildren) {
        if (decl.type !== 'variable_declarator') continue;
        const nameNode = decl.childForFieldName('name');
        const name = nameNode ? textOf(nameNode, source) : '';
        if (!name || nameNode?.type === 'object_pattern' || nameNode?.type === 'array_pattern') {
          continue; // skip destructuring patterns — no single stable name
        }
        const value = decl.childForFieldName('value');
        let kind: SymbolKind = isConst ? 'const' : 'variable';
        if (
          value &&
          (value.type === 'arrow_function' ||
            value.type === 'function' ||
            value.type === 'function_expression')
        ) {
          kind = 'function';
        }
        // Heuristic: PascalCase const => UI component (nice for the map).
        if (/^[A-Z]/.test(name) && kind === 'function') kind = 'component';
        pushSym(out, seen, name, kind);
      }
      break;
    }
    default:
      break;
  }
}

// --- import collection ------------------------------------------------------

function collectImport(
  node: any,
  source: string,
  filePath: string,
  out: ExtractedImport[],
  seen: Set<string>
): void {
  let raw: string | undefined;

  if (node.type === 'import_statement') {
    const src = node.childForFieldName('source') ?? findString(node);
    raw = src ? stripQuotes(textOf(src, source)) : undefined;
  } else if (node.type === 'export_statement') {
    // `export { x } from './y'` / `export * from './y'`
    const src = node.childForFieldName('source') ?? findString(node);
    if (src) raw = stripQuotes(textOf(src, source));
  } else {
    // `const x = require('./y')` style — find a require(...) call inside.
    const req = findRequire(node, source);
    if (req) raw = req;
  }

  if (!raw) return;
  const resolved = resolveImport(raw, filePath);
  const dedupeKey = resolved.external ? `ext:${resolved.resolved}` : `loc:${resolved.resolved}`;
  if (seen.has(dedupeKey)) return;
  seen.add(dedupeKey);
  out.push({ raw, resolved: resolved.resolved, external: resolved.external });
}

/**
 * Resolve an import specifier.
 *  - Relative ('./x', '../x') -> project-style path of the target file WITHOUT
 *    extension, computed relative to PROJECT_ROOT-agnostic posix path of the
 *    importer's directory. Callers normalize against the real project root.
 *  - Bare ('react', '@scope/pkg', 'node:fs') -> external = true, resolved =
 *    the package name (scope-aware, first path segment for unscoped).
 */
export function resolveImport(
  raw: string,
  importerPath: string
): { resolved: string; external: boolean } {
  if (raw.startsWith('.')) {
    const dir = path.posix.dirname(toPosix(importerPath));
    const joined = path.posix.normalize(path.posix.join(dir, raw));
    return { resolved: stripExt(joined), external: false };
  }
  // Bare specifier -> npm package / builtin. Keep the package name only.
  let pkg = raw;
  if (raw.startsWith('@')) {
    const parts = raw.split('/');
    pkg = parts.slice(0, 2).join('/'); // @scope/name
  } else {
    pkg = raw.split('/')[0]; // name (drop deep import path)
  }
  return { resolved: pkg, external: true };
}

// --- node helpers -----------------------------------------------------------

function namedChildren(node: any): any[] {
  // A program node may wrap statements; just walk its named children.
  return node.namedChildren ?? [];
}

function unwrapExport(node: any): any {
  if (node.type !== 'export_statement') return node;
  // `export <decl>` — the declaration is a named child (skip the `default` kw).
  const decl =
    node.childForFieldName?.('declaration') ??
    node.namedChildren.find((c: any) =>
      [
        'function_declaration',
        'generator_function_declaration',
        'class_declaration',
        'abstract_class_declaration',
        'interface_declaration',
        'type_alias_declaration',
        'enum_declaration',
        'lexical_declaration',
        'variable_declaration',
      ].includes(c.type)
    );
  return decl ?? node;
}

function nameOf(node: any, source: string): string {
  const n = node.childForFieldName?.('name');
  if (n) return textOf(n, source);
  // Fallback: first identifier-ish named child.
  const ident = node.namedChildren?.find((c: any) =>
    ['identifier', 'type_identifier', 'property_identifier'].includes(c.type)
  );
  return ident ? textOf(ident, source) : '';
}

function findString(node: any): any {
  return node.namedChildren?.find((c: any) => c.type === 'string');
}

function findRequire(node: any, source: string): string | undefined {
  // Cheap: only look at top-level `const x = require('...')` shapes.
  if (node.type !== 'lexical_declaration' && node.type !== 'variable_declaration') {
    return undefined;
  }
  const txt = textOf(node, source);
  const m = txt.match(/require\(\s*['"]([^'"]+)['"]\s*\)/);
  return m ? m[1] : undefined;
}

function textOf(node: any, source: string): string {
  if (typeof node.text === 'string') return node.text;
  return source.slice(node.startIndex, node.endIndex);
}

function stripQuotes(s: string): string {
  return s.replace(/^['"`]|['"`]$/g, '');
}

function stripExt(p: string): string {
  return p.replace(/\.(tsx|ts|jsx|js|mjs|cjs)$/i, '');
}

function toPosix(p: string): string {
  return p.split(path.sep).join(path.posix.sep);
}

function pushSym(
  out: ExtractedSymbol[],
  seen: Set<string>,
  name: string,
  kind: SymbolKind
): void {
  if (!name) return;
  const key = `${kind}:${name}`;
  if (seen.has(key)) return;
  seen.add(key);
  out.push({ name, kind });
}

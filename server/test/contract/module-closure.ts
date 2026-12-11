/**
 * The files the server can load, found without booting it: from an entry
 * file, every static import, `export … from` and `import('…')` with a literal
 * specifier, resolved by the server's own resolve hook (`server/hooks.mts`),
 * so the alias map applies exactly as at run time. Packages are not followed,
 * except where the hook swaps one for a fork shim.
 *
 * The boot test records what a real `serve` loads; this walk also sees modules
 * a boot only loads on a later path (a command, a lazy import), which is what
 * a scan of the calls they make needs.
 *
 * It follows string-literal `import`, `export … from` and `import('…')` only.
 * A worker started with `new Worker(new URL(…))`, a template-literal or
 * `data:` import, and `.vue` files are not followed.
 */
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import ts from 'typescript';

import { resolve as resolveLikeServer } from '../../hooks.mts';

const SCANNED = /\.(?:[cm]?js|[cm]?ts)$/;

function importedSpecifiers(file: string): string[] {
    const source = ts.createSourceFile(file, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
    const specifiers: string[] = [];
    const visit = (node: ts.Node) => {
        if (
            (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
            node.moduleSpecifier &&
            ts.isStringLiteralLike(node.moduleSpecifier)
        ) {
            // `import type` and `export type` never load anything.
            const typeOnly = ts.isImportDeclaration(node) ? node.importClause?.isTypeOnly : node.isTypeOnly;
            if (!typeOnly) {
                specifiers.push(node.moduleSpecifier.text);
            }
        } else if (
            ts.isCallExpression(node) &&
            node.expression.kind === ts.SyntaxKind.ImportKeyword &&
            node.arguments.length > 0 &&
            ts.isStringLiteralLike(node.arguments[0])
        ) {
            specifiers.push(node.arguments[0].text);
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return specifiers;
}

const LOCAL_SPECIFIER = /^(?:\.{1,2}\/|\/|file:)/;

/**
 * Where `specifier` loads from, or null for a package the hook does not swap.
 * Throws for a relative or absolute specifier that resolves to nothing: a
 * broken local import would otherwise leave a closure that looks complete.
 */
async function resolveFrom(specifier: string, parent: string): Promise<string | null> {
    const result = await resolveLikeServer(specifier, { parentURL: pathToFileURL(parent).href }, () => null);
    if (!result?.url?.startsWith('file:')) {
        if (LOCAL_SPECIFIER.test(specifier)) {
            throw new Error(`Cannot resolve '${specifier}' imported by ${parent}`);
        }
        return null;
    }
    return fileURLToPath(result.url);
}

/**
 * Every fork and upstream source file reachable from `entries`, absolute
 * paths. Throws if an entry is missing or a local import resolves to
 * nothing; files under `node_modules` are left out.
 */
export async function serverModuleClosure(entries: string[]): Promise<string[]> {
    const seen = new Set<string>();
    const queue = entries.map((entry) => path.resolve(entry));
    while (queue.length > 0) {
        const file = queue.pop();
        if (seen.has(file)) {
            continue;
        }
        seen.add(file);
        for (const specifier of importedSpecifiers(file)) {
            const target = await resolveFrom(specifier, file);
            if (target && SCANNED.test(target) && !target.split(/[\\/]/).includes('node_modules')) {
                queue.push(target);
            }
        }
    }
    return [...seen].toSorted();
}

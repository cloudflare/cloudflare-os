// The one place the build reads a module's syntax. A regex over JavaScript has no end of ways to
// be misled -- a specifier in a comment, a keyword in a string, an escape in a path, a comment
// ended by a line terminator the pattern did not list -- so the imports are read from the syntax
// tree the TypeScript compiler builds instead, which a comment or a string cannot reach into.

import { typescriptApi } from "@gadgets/scripts/typescript-api";
import {
  type Expression, isAsExpression, isBindingElement, isCallExpression, isClassDeclaration,
  isClassExpression, isEnumDeclaration, isExportDeclaration, isExternalModuleReference,
  isFunctionDeclaration, isFunctionExpression, isIdentifier, isImportClause, isImportDeclaration,
  isImportEqualsDeclaration, isImportSpecifier, isImportTypeNode, isLiteralTypeNode,
  isNamespaceImport, isNonNullExpression, isParameterDeclaration, isParenthesizedExpression,
  isSatisfiesExpression, isStringLiteralLikeNode, isTypeAssertion, isVariableDeclaration,
  type Node, SyntaxKind,
} from "typescript/ast";

/** What the build needs to know about one module's imports, read from its syntax tree. */
export interface ModuleScan {
  /**
   * Every module specifier written as a string literal, decoded: the operand of a static
   * `import`/`export ... from` declaration or of `import x = require("...")`, of a literal
   * `import()` or `require()` call, and of a type-position `import("...")`, which the compiled
   * output never shows.
   */
  specifiers: string[];
  /**
   * The keyword of the first `import()` or `require()` whose operand is not one string literal.
   * A `require` wrapped in parentheses or a type assertion (`(require as any)(...)`) counts, since
   * the bundler looks through those too (see {@link unwrap}).
   */
  dynamic?: "import" | "require";
  /**
   * Whether the module binds the name `require` itself -- a variable, parameter, function, class
   * or import of that name. The scan reads a bare `require(...)` as the module loader, as the
   * bundler does when the name is unbound; a module that rebinds it would be misread in both
   * directions, so the build refuses it instead.
   */
  rebindsRequire?: true;
}

/** Whether `node` declares a value binding named `require` (see {@link ModuleScan.rebindsRequire}). */
function bindsRequire(node: Node): boolean {
  const declaration = isVariableDeclaration(node) || isParameterDeclaration(node) ||
      isBindingElement(node) || isFunctionDeclaration(node) ||
      isFunctionExpression(node) || isClassDeclaration(node) || isClassExpression(node) ||
      isEnumDeclaration(node) || isImportClause(node) || isImportSpecifier(node) ||
      isNamespaceImport(node) || isImportEqualsDeclaration(node);
  return declaration && node.name !== undefined && isIdentifier(node.name) &&
      node.name.text === "require";
}

/**
 * Strips the wrappers esbuild drops from a callee before it recognises `require`: parentheses and
 * the type-only `as`, `satisfies`, `!` and `<T>` assertions, all of which leave the value untouched.
 * `(require as any)(p)` is a require call to the bundler, so it has to be one here. A comma
 * expression `(0, require)(p)` is deliberately not unwrapped: esbuild does not treat it as a
 * require call either, leaving it to the `__require` shim the output check catches.
 */
function unwrap(expression: Expression): Expression {
  while (isParenthesizedExpression(expression) || isAsExpression(expression) ||
      isSatisfiesExpression(expression) || isNonNullExpression(expression) ||
      isTypeAssertion(expression)) {
    expression = expression.expression;
  }
  return expression;
}

/**
 * Reads `source`, the module at `path`, for its imports. The path's extension decides whether it
 * is parsed as TypeScript or JavaScript. Never throws: a malformed module yields the best tree the
 * parser can make of it, and the bundler is the judge of its syntax afterwards.
 */
export function scanModule(path: string, source: string): ModuleScan {
  using retained = typescriptApi().createSourceFile(path, source);
  const file = retained.sourceFile;
  const scan: ModuleScan = { specifiers: [] };
  const specifier = (node: Node | undefined): void => {
    if (node !== undefined && isStringLiteralLikeNode(node)) scan.specifiers.push(node.text);
  };
  const visit = (node: Node): void => {
    if (bindsRequire(node)) scan.rebindsRequire = true;
    if (isImportDeclaration(node) || isExportDeclaration(node)) {
      specifier(node.moduleSpecifier);
    } else if (isImportEqualsDeclaration(node)) {
      if (isExternalModuleReference(node.moduleReference)) {
        specifier(node.moduleReference.expression);
      }
    } else if (isImportTypeNode(node)) {
      if (isLiteralTypeNode(node.argument)) specifier(node.argument.literal);
    } else if (isCallExpression(node)) {
      // A bare `require` only: `foo.require(...)` is a method of that name, not the keyword. A
      // local binding of the name is refused above rather than resolved here.
      const callee = unwrap(node.expression);
      const keyword = callee.kind === SyntaxKind.ImportKeyword ? "import"
          : isIdentifier(callee) && callee.text === "require" ? "require"
          : undefined;
      if (keyword !== undefined) {
        // The first argument names the module; `import("./x", { with: ... })` is a literal import.
        const [operand] = node.arguments;
        if (operand !== undefined && isStringLiteralLikeNode(operand)) {
          scan.specifiers.push(operand.text);
        } else {
          scan.dynamic ??= keyword;
        }
      }
    }
    node.forEachChild(visit);
  };
  visit(file);
  return scan;
}

import { defineConfig } from 'vite-plus'

/**
 * workshop-frontend-experimental: imports of these folders of `src/`, whether by the `@/` alias or by a relative
 * path from as deep as the app's folders go, which the alias alone would let through.
 */
const appFolders = (...folders: string[]) =>
  folders.flatMap((folder) => [`@/${folder}/*`, `../${folder}/*`, `../../${folder}/*`, `../../../${folder}/*`])

// workshop-frontend-experimental: the folders that talk to the backend. UI layers must not import them.
const DATA_LAYERS = appFolders('rpc', 'chat', 'workspaces', 'aside', 'library', 'gadgets', 'connections', 'gatekeeperApps', 'settings', 'automations', 'notifications', 'feedbackReports')
const DATA_LAYERS_MESSAGE =
  'UI layers take plain props and callbacks. Data and RPC code lives in rpc/, chat/, workspaces/, aside/, library/, gadgets/, connections/, gatekeeperApps/, settings/, automations/, notifications/ and feedbackReports/, and routes connect it.'
// workshop-frontend-experimental: the development-only gallery, which nothing that ships may import.
const GALLERY = { group: appFolders('gallery'), message: 'The gallery is for development only.' }

/**
 * Repo-wide toolchain config. Today this is the lint ruleset, moved here from `.oxlintrc.json` so
 * there is one place to look: `vp lint` reads it, and `vp check` runs lint without the format step
 * because the tree is not oxfmt-clean.
 */
export default defineConfig({
  check: {
    // The repo has never been formatted with oxfmt, so `vp check` would report every file. Left off
    // until somebody wants to do that sweep; `vp fmt` still works if invoked directly.
    fmt: false,
  },
  lint: {
    categories: {
      correctness: 'error',
      suspicious: 'error',
    },
    plugins: ['typescript', 'unicorn', 'oxc', 'import'],
    jsPlugins: ['./scripts/oxlint-plugin.ts'],
    options: {
      // Note: type-aware linting is intentionally not enabled yet.
      // Enabling them is its own change: triage the first run's findings, decide a `no-floating-promises` policy (RPC promise
      // pipelining deliberately leaves promises unawaited, so the default rule flags idiomatic
      // code), and budget for the tsgo pass every lint run would add on top of today's ~1s.
      // Full type safety is still enforced by `tsc` via the `build` script.
      typeAware: false,
    },
    env: {
      es2024: true,
    },
    rules: {
      // Exported API declaration documentation is surfaced by TypeScript in IDE
      // hovers only when it uses JSDoc syntax. Ordinary implementation comments stay `//`.
      'gadgets/prefer-jsdoc': 'error',

      // False positives: gatekeepers import `.txt` files as bundled text assets,
      // which the import resolver reports as "no default export".
      'import/default': 'off',

      // Side-effect imports are used deliberately: CSS (`./styles.css`) and the
      // Workers runtime registration import (`cloudflare:workers`).
      'import/no-unassigned-import': 'off',

      // Comment-only placeholder/reference modules are kept intentionally
      // (e.g. App.tsx, gatekeeper-cloudflare/src/types.d.ts).
      'unicorn/no-empty-file': 'off',

      // Conflicts with our convention of prefixing intentionally-unused bindings
      // with `_` (see no-unused-vars below).
      'no-underscore-dangle': 'off',

      // Do not require churny `_` prefixes on unused callback/interface parameters
      // or catch bindings, but still flag unused imports and local variables.
      'no-unused-vars': [
        'error',
        {
          args: 'none',
          caughtErrors: 'none',
          varsIgnorePattern: '^_',
          ignoreRestSiblings: true,
        },
      ],

      // TypeScript 7 (tsgo) type-checks only; it currently ships no JS compiler API. The build-time
      // transpilers that need one import the `typescript6` alias instead. Bare `typescript`
      // resolves to 7.x, where the missing API is a runtime failure on whichever code path
      // reaches it rather than anything the type check or the build would catch.
      'no-restricted-imports': [
        'error',
        {
          paths: [
            {
              name: 'typescript',
              message:
                'TypeScript 7 (tsgo) currently ships no JS compiler API. Import the `typescript6` alias for transpileModule/createProgram. `import type` is fine.',
              allowTypeImports: true,
            },
          ],
        },
      ],

      // Genuine improvements, but churny/judgmental for an initial rollout. Kept
      // visible as warnings for incremental cleanup rather than blocking CI.
      'no-shadow': 'warn',
      'typescript/no-this-alias': 'warn',
      'typescript/no-extraneous-class': 'warn',
      'unicorn/consistent-function-scoping': 'warn',
    },
    ignorePatterns: [
      '**/dist/**',
      '**/generated/**',
      // Bundled blueprint files are user-authored gadget source extracted verbatim for review. They
      // do not follow the host repository's lint rules and must round-trip without code changes.
      '**/bundled-blueprints/blueprints/*/files/**',
      // The draft editor is kept as it was written, which was not to these rules.
      'packages/workshop-frontend-experimental/src/billow/**',
      '**/*.gen.ts',
      '**/node_modules/**',
      '**/.wrangler/**',
      '**/worker-configuration.d.ts',
    ],
    overrides: [
      {
        files: ['packages/workshop-frontend/**/*.{ts,tsx}'],
        plugins: ['typescript', 'unicorn', 'oxc', 'import', 'react', 'jsx-a11y'],
        env: {
          browser: true,
          es2024: true,
        },
      },
      {
        files: ['packages/workshop-frontend-experimental/**/*.{ts,tsx}'],
        plugins: ['typescript', 'unicorn', 'oxc', 'import', 'react', 'jsx-a11y'],
        env: {
          browser: true,
          es2024: true,
        },
      },
      {
        // workshop-frontend-experimental layering: components <- blocks <- layouts <- routes. Imports point down
        // only. An override replaces the base `no-restricted-imports` entry, so the `typescript`
        // restriction is repeated.
        // `hooks/` holds feature-independent hooks, at the level of components.
        files: ['packages/workshop-frontend-experimental/src/{components,hooks}/**/*.{ts,tsx}'],
        rules: {
          'no-restricted-imports': [
            'error',
            {
              paths: [{ name: 'typescript', allowTypeImports: true, message: 'Import `typescript6` instead.' }],
              patterns: [
                {
                  group: appFolders('blocks', 'layouts', 'routes'),
                  message: 'Components are the lowest layer; they cannot import blocks, layouts or routes.',
                },
                { group: DATA_LAYERS, message: DATA_LAYERS_MESSAGE },
                GALLERY,
              ],
            },
          ],
        },
      },
      {
        files: ['packages/workshop-frontend-experimental/src/blocks/**/*.{ts,tsx}'],
        rules: {
          'no-restricted-imports': [
            'error',
            {
              paths: [{ name: 'typescript', allowTypeImports: true, message: 'Import `typescript6` instead.' }],
              patterns: [
                {
                  group: appFolders('layouts', 'routes'),
                  message: 'Blocks compose components; they cannot import layouts or routes.',
                },
                { group: DATA_LAYERS, message: DATA_LAYERS_MESSAGE },
                GALLERY,
              ],
            },
          ],
        },
      },
      {
        files: ['packages/workshop-frontend-experimental/src/layouts/**/*.{ts,tsx}'],
        rules: {
          'no-restricted-imports': [
            'error',
            {
              paths: [{ name: 'typescript', allowTypeImports: true, message: 'Import `typescript6` instead.' }],
              patterns: [
                { group: appFolders('routes'), message: 'Layouts are composed by routes, not the reverse.' },
                { group: DATA_LAYERS, message: DATA_LAYERS_MESSAGE },
                GALLERY,
              ],
            },
          ],
        },
      },
      {
        // The data folders feed the UI through routes; they never import routes themselves.
        files: ['packages/workshop-frontend-experimental/src/{rpc,chat,workspaces,aside,library,gadgets,connections,gatekeeperApps,settings,automations,notifications,feedbackReports}/**/*.{ts,tsx}'],
        rules: {
          'no-restricted-imports': [
            'error',
            {
              paths: [{ name: 'typescript', allowTypeImports: true, message: 'Import `typescript6` instead.' }],
              patterns: [{ group: appFolders('routes'), message: 'Data code cannot import routes.' }, GALLERY],
            },
          ],
        },
      },
      {
        // Plain modules any layer may use: what a file is (`files/`) and what is kept on this
        // device (`prefs/`). They know no UI and no backend.
        files: ['packages/workshop-frontend-experimental/src/{files,prefs}/**/*.{ts,tsx}'],
        rules: {
          'no-restricted-imports': [
            'error',
            {
              paths: [{ name: 'typescript', allowTypeImports: true, message: 'Import `typescript6` instead.' }],
              patterns: [
                {
                  group: appFolders('components', 'hooks', 'blocks', 'layouts', 'routes', 'gallery'),
                  message: 'files/ and prefs/ are plain modules beneath every layer; they cannot import UI.',
                },
                { group: DATA_LAYERS, message: 'files/ and prefs/ are plain modules beneath every layer; they cannot import data code.' },
              ],
            },
          ],
        },
      },
      {
        // Gatekeeper configurator UIs use a classic JSX runtime with the `h`
        // pragma rather than the automatic react-jsx runtime.
        files: ['packages/gatekeeper-*/**/*.tsx'],
        plugins: ['typescript', 'unicorn', 'oxc', 'import', 'react'],
        env: {
          browser: true,
          es2024: true,
        },
      },
      {
        // Cloudflare Workers backends: worker/service-worker global scope.
        files: [
          'packages/workshop-backend/**/*.ts',
          'packages/router/**/*.ts',
          'packages/gatekeeper-*/src/**/*.ts',
          'packages/pdf-renderer/src/**/*.ts',
          'packages/workshop-shared/**/*.ts',
          'packages/typed-storage/**/*.ts',
        ],
        env: {
          serviceworker: true,
          es2024: true,
        },
      },
      {
        // Declarations the agent receives as verbatim text (mostly through a `.txt` symlink to the
        // file), so nothing resolves their imports for it.
        files: [
          'packages/gatekeeper-*/src/*types.d.ts',
          'packages/mcp-shared/src/types.d.ts',
          'packages/workshop-backend/src/*-binding.d.ts',
        ],
        // Configurator declarations type the iframe-facing `ui` API, not the agent's, and import
        // freely. `*` above already stops at `src/`; this keeps a wider glob from reaching them.
        excludeFiles: ['**/configurator/**'],
        rules: {
          'gadgets/self-contained-agent-types': 'error',
        },
      },
      {
        // What a gatekeeper's types do not enforce of the observer contract in the
        // write-gatekeeper skill. A new package is checked. The excluded ones predate the
        // contract and migrate under the skill's other rules, or are the kit, a library: take a
        // gatekeeper off this list once it has migrated, and add none. The MCP Portal gatekeeper
        // would pass today only because its class extends a shared base.
        files: ['packages/gatekeeper-*/src/**/*.ts'],
        excludeFiles: [
          'packages/gatekeeper-{cloudflare,confluence,context,github,gitlab,google,kit,linear,mcp}/**',
          'packages/gatekeeper-{mcp-portal,microsoft,notion,scheduler,slack,supabase,websearch,x,zoominfo}/**',
        ],
        rules: {
          'gadgets/new-gatekeeper-observer-contract': 'error',
        },
      },
      {
        // `type-bundle.ts` strips exactly these imports before concatenating the imported
        // declarations into the same agent bundle, so they do resolve for the agent. The
        // rendering declarations are sent to an agent that already holds that bundle.
        files: [
          'packages/gatekeeper-google/src/{docs,drive,drive-read,sheets,slides,tasks}-types.d.ts',
          'packages/gatekeeper-google/src/{sheets,slides}-rendering-types.d.ts',
        ],
        rules: {
          'gadgets/self-contained-agent-types': [
            'error',
            {
              allow: [
                './comment-types', './docs-read-types', './docs-types', './drive-read-types',
                './sheets-read-types', './sheets-types', './slides-read-types', './slides-types',
                './task-list-types',
              ],
            },
          ],
        },
      },
      {
        files: ['**/*.test.ts', '**/*.test.tsx', '**/vitest.config.ts'],
        plugins: ['typescript', 'unicorn', 'oxc', 'import', 'vitest'],
        env: {
          vitest: true,
          es2024: true,
        },
      },
      {
        // Hook tests capture the hook's return value from a throwaway probe component into a `let`
        // in the enclosing `describe` -- reassigning an outer variable during render is the whole
        // point there, not the production side effect this rule guards against.
        files: ['packages/workshop-frontend/**/*.test.tsx'],
        plugins: ['typescript', 'unicorn', 'oxc', 'import', 'react', 'jsx-a11y', 'vitest'],
        rules: {
          'react/globals': 'off',
        },
      },
      {
        // Node programs: the repo's scripts, and the `cf-os api` CLI (packages/api-cli), which Node
        // runs from its TypeScript sources.
        files: ['scripts/**/*.ts', 'packages/api-cli/**/*.ts'],
        env: {
          node: true,
          es2024: true,
        },
      },
      {
        // `scripts/` and `packages/api-cli` tests run under `node --test`, not vitest, so they must
        // not pick up the vitest override above (which would supply vitest globals and drop
        // `env: node`). Ordered last so it wins over that entry.
        files: ['scripts/**/*.test.ts', 'packages/api-cli/**/*.test.ts'],
        plugins: ['typescript', 'unicorn', 'oxc', 'import'],
        env: {
          node: true,
          es2024: true,
        },
      },
      {
        // The integration-test toolkit owns the capnweb boundary. A repo that vendors this one as a
        // submodule installs its own workspace and this repo's separately, so it ends up with two
        // copies of capnweb, and a stub minted by one copy is unserialisable by the other's session --
        // an error that only shows up once the installs are split, i.e. in CI. So value imports are
        // restricted to rpc-client.ts, which wraps stub minting in stubFor().
        files: ['packages/integration-tests/**/*.ts'],
        rules: {
          // Overrides replace this rule's options rather than merging them, so the repo-wide
          // `typescript` restriction has to be repeated alongside the capnweb one to survive here.
          'no-restricted-imports': [
            'error',
            {
              paths: [
                {
                  name: 'capnweb',
                  message:
                    'Mint stubs via stubFor() from rpc-client: a consumer repo can hold two capnweb copies, and a stub from the wrong one fails to serialise. `import type` is fine.',
                  allowTypeImports: true,
                },
                {
                  name: 'typescript',
                  message:
                    'TypeScript 7 (tsgo) currently ships no JS compiler API. Import the `typescript6` alias for transpileModule/createProgram. `import type` is fine.',
                  allowTypeImports: true,
                },
              ],
            },
          ],
        },
      },
      {
        files: ['packages/integration-tests/src/rpc-client.ts'],
        rules: {
          'no-restricted-imports': 'off',
        },
      },
    ],
  },
})

import { defineConfig } from 'oxlint';

/**
 * Only server/src/db/ opens a SQLite connection. Part of every
 * `no-restricted-imports` below that covers fork code, since a later
 * override's setting replaces an earlier one's for the same file. Tests are
 * exempt: several build fixture databases with node:sqlite directly.
 */
const SQLITE_MESSAGE =
    'Only server/src/db/ opens a SQLite connection; use the database handle or window.SQLite instead.';
const NODE_SQLITE = { name: 'node:sqlite', message: SQLITE_MESSAGE };

export default defineConfig({
    options: {
        typeAware: true
        // this fails too much stuff, needs better function types or typescript
        //typeCheck: true
    },
    plugins: ['vue', 'vitest', 'promise', 'node', 'jsdoc', 'import', 'oxc', 'unicorn', 'typescript', 'eslint'],
    jsPlugins: [
        {
            // this is used only for eslint-js/no-restricted-syntax, replacing it would be great
            name: 'eslint-js',
            specifier: 'oxlint-plugin-eslint'
        }
    ],
    // This config lints only the fork's own code: vrcx/ and overlay/ are
    // ignored below and linted with upstream's config. Overrides cannot set
    // categories, so the fork's category is set here.
    categories: {
        correctness: 'error',
        suspicious: 'error',
        perf: 'error'
    },
    // vrcx/ (upstream, the patches and the overlay copies) is linted with its
    // own config: `pnpm --dir vrcx exec oxlint`.
    // The scan fixtures are deliberately odd code for the contract scanners to read.
    ignorePatterns: ['build/**', 'vrcx/**', 'overlay/**', 'server/test/contract/fixtures/**'],
    env: {
        // specified in overrides
    },
    rules: {
        'no-unused-vars': 'warn',
        'no-case-declarations': 'off',
        'no-control-regex': 'warn',
        'constructor-super': 'error',
        'for-direction': 'error',
        'no-async-promise-executor': 'error',
        'no-class-assign': 'error',
        'no-compare-neg-zero': 'error',
        'no-cond-assign': 'error',
        'no-const-assign': 'error',
        'no-constant-binary-expression': 'error',
        'no-constant-condition': 'error',
        'no-debugger': 'error',
        'no-delete-var': 'error',
        'no-dupe-class-members': 'error',
        'no-dupe-else-if': 'error',
        'no-dupe-keys': 'error',
        'no-duplicate-case': 'error',
        'no-empty': 'error',
        'no-empty-character-class': 'error',
        'no-empty-pattern': 'error',
        'no-empty-static-block': 'error',
        'no-ex-assign': 'error',
        'no-extra-boolean-cast': 'error',
        'no-fallthrough': 'error',
        'no-func-assign': 'error',
        'no-global-assign': 'error',
        'no-import-assign': 'error',
        'no-invalid-regexp': 'error',
        'no-irregular-whitespace': 'error',
        'no-loss-of-precision': 'error',
        'no-misleading-character-class': 'error',
        'no-new-native-nonconstructor': 'error',
        'no-nonoctal-decimal-escape': 'error',
        'no-obj-calls': 'error',
        'no-prototype-builtins': 'error',
        'no-redeclare': 'error',
        'no-regex-spaces': 'error',
        'no-self-assign': 'error',
        'no-setter-return': 'error',
        'no-shadow-restricted-names': 'error',
        'no-sparse-arrays': 'error',
        'no-this-before-super': 'error',
        'no-unexpected-multiline': 'error',
        'no-unsafe-finally': 'error',
        'no-unsafe-negation': 'error',
        'no-unsafe-optional-chaining': 'error',
        'no-unused-labels': 'error',
        'no-unused-private-class-members': 'error',
        'no-useless-backreference': 'error',
        'no-useless-catch': 'error',
        'no-useless-escape': 'error',
        'no-with': 'error',
        'require-yield': 'error',
        'use-isnan': 'error',
        'valid-typeof': 'error',
        'vue/no-arrow-functions-in-watch': 'error',
        'vue/no-deprecated-destroyed-lifecycle': 'error',
        'vue/no-export-in-script-setup': 'error',
        'vue/no-lifecycle-after-await': 'error',
        'vue/prefer-import-from-vue': 'error',
        'vue/valid-define-emits': 'error',
        'vue/valid-define-props': 'error'
        //'vue/no-mutating-props': 'warn',
        //'vue/multi-word-component-names': 'off',
        //'vue/no-v-text-v-html-on-component': 'off',
        //'vue/no-use-v-if-with-v-for': 'warn',
    },
    overrides: [
        {
            // The fork's own code: promises that are dropped or used where a
            // value is expected, on top of the correctness category.
            files: ['server/**', 'shared/**', 'client-web/**', 'client-desktop/**', 'scripts/**'],
            rules: {
                // Both need strictNullChecks, which the fork's loose project
                // does not set (AGENTS.md §1, "Language"): they report once
                // per file instead of linting it.
                'typescript/no-useless-default-assignment': 'off',
                'typescript/no-unnecessary-boolean-literal-compare': 'off',
                // In a project without strict types an untyped mock gains
                // nothing from a type parameter.
                'vitest/require-mock-type-parameters': 'off',
                // The project is not strict, so most values are untyped and an
                // assertion is how a type is stated at all.
                'typescript/no-unsafe-type-assertion': 'off',
                // Node's and VRChat's own field names start with underscores.
                'eslint/no-underscore-dangle': 'off',
                // Without strictNullChecks a value typed string or boolean may
                // still be null or undefined, so String() and Boolean() do
                // change it, and removing them would change behaviour.
                'typescript/no-unnecessary-type-conversion': 'off',
                // Vitest's expect takes a message as its second argument.
                'vitest/valid-expect': ['error', { maxArgs: 2 }],
                // The fork turns untyped client input into strings with
                // String() on purpose, and without strict types the rule
                // cannot tell such a value from an object: kept as a warning.
                'typescript/no-base-to-string': 'warn',
                'typescript/no-floating-promises': 'error',
                'typescript/no-misused-promises': 'error',
                'promise/always-return': ['error', { ignoreLastCallback: true }],
                'promise/no-promise-in-callback': 'warn',
                'import/no-cycle': 'error',
                // The upstream facades name the function each declaration
                // mirrors, and the contract it is held to.
                'jsdoc/check-tag-names': ['error', { definedTags: ['upstream', 'contract'] }]
            }
        },
        {
            // The clients never load server code; what both sides share is in shared/.
            files: ['client-web/**', 'client-desktop/**'],
            rules: {
                'no-restricted-imports': [
                    'error',
                    {
                        paths: [NODE_SQLITE],
                        patterns: [
                            {
                                group: ['**/server/**'],
                                message: 'Client code does not import server code.'
                            }
                        ]
                    }
                ]
            }
        },
        {
            // The state host is the Node headless client process: it loads
            // upstream's store graph through the server's resolve hook and
            // bootstrap (`server/src/app.ts`), like the test harness does.
            // It is never part of the browser or Electron bundles.
            files: ['client-desktop/state-host/**'],
            rules: {
                'no-restricted-imports': ['error', { paths: [NODE_SQLITE] }]
            }
        },
        {
            // Code both sides use depends on neither upstream nor the server.
            files: ['shared/**'],
            rules: {
                'no-restricted-imports': [
                    'error',
                    {
                        paths: [NODE_SQLITE],
                        patterns: [
                            {
                                group: ['**/vrcx/**', '**/server/**'],
                                message: 'shared/ does not import upstream or server code.'
                            }
                        ]
                    }
                ]
            }
        },
        {
            // Tests step through their cases in order, on shared state, and
            // keep each helper beside the cases that use it.
            files: ['server/test/**'],
            rules: {
                'eslint/no-await-in-loop': 'off',
                'unicorn/consistent-function-scoping': 'off',
                // scenario() registers its body as a test (server/test/scenarios/scenario.ts).
                'vitest/no-standalone-expect': ['error', { additionalTestBlockFunctions: ['scenario'] }]
            }
        },
        {
            // front end that uses browser and vue, with custom globals, excluding tests
            files: ['src/**'],
            excludeFiles: ['**/__tests__/**', '**/*.spec.*', '**/*.test.*'],
            env: {
                browser: true,
                vue: true
            },
            globals: {
                CefSharp: 'readonly',
                VRCX: 'readonly',
                VRCXStorage: 'readonly',
                SQLite: 'readonly',
                LogWatcher: 'readonly',
                Discord: 'readonly',
                AppApi: 'readonly',
                AppApiVr: 'readonly',
                WebApi: 'readonly',
                AssetBundleManager: 'readonly',
                WINDOWS: 'readonly',
                LINUX: 'readonly',
                WEB: 'readonly',
                VERSION: 'readonly',
                NIGHTLY: 'readonly',
                webApiService: 'readonly',
                process: 'readonly',
                AppDebug: 'readonly',
                updateService: 'readonly'
            },
            rules: {
                'eslint-js/no-restricted-syntax': [
                    'error',
                    {
                        selector:
                            "AssignmentExpression[left.type='MemberExpression'][left.object.type='Identifier'][left.object.name=/Store$/]",
                        message: 'Do not mutate store state directly via *Store.* assignment. Use owner-store actions.'
                    },
                    {
                        selector:
                            "UpdateExpression[argument.type='MemberExpression'][argument.object.type='Identifier'][argument.object.name=/Store$/]",
                        message:
                            'Do not mutate store state directly via *Store.* update operators. Use owner-store actions.'
                    }
                ]
            }
        },
        {
            // electron build, and util and build scripts that run on node, excluding tests
            files: [
                'src-electron/**',
                'src/localization/**',
                'src/shared/utils/localizationHelperCLI.*',
                'build-scripts/**'
            ],
            excludeFiles: ['**/__tests__/**', '**/*.spec.*', '**/*.test.*'],
            env: {
                node: true
            }
        },
        {
            // The server and scripts outside server/src/db/; the clients and
            // shared/ carry the same path in their own overrides above.
            files: ['server/**', 'scripts/**'],
            excludeFiles: ['server/src/db/**', 'server/test/**'],
            rules: {
                'no-restricted-imports': ['error', { paths: [NODE_SQLITE] }]
            }
        },
        {
            // `no-restricted-imports` also catches `import('node:sqlite')`;
            // this catches the built-in lookup it does not see.
            files: ['server/**', 'shared/**', 'client-web/**', 'client-desktop/**', 'scripts/**'],
            excludeFiles: ['server/src/db/**', 'server/test/**'],
            rules: {
                'eslint-js/no-restricted-syntax': [
                    'error',
                    {
                        selector:
                            "CallExpression[callee.property.name='getBuiltinModule'][arguments.0.value=/^(node:)?sqlite$/]",
                        message: SQLITE_MESSAGE
                    }
                ]
            }
        },
        {
            // tests using vitest through node
            files: ['**/__tests__/**', '**/*.spec.*', '**/*.test.*'],
            env: {
                node: true,
                vitest: true,
                vue: true
            }
        }
    ]
});

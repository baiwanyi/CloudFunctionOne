/**
 * 云函数工程的 ESLint 扁平配置：类型感知规则，去掉 React 相关插件。
 * 复用约定：import 分组按 builtin → external → sibling 排列，组内字母升序、组间不留空行；
 * 类型检查以本目录 tsconfig.json 为项目源。
 * 关键约束：全局禁用 inline 配置（不得用 eslint-disable 规避规则）；禁止 any、禁止双重断言。
 */
import js from '@eslint/js'
import prettier from 'eslint-config-prettier'
import { createTypeScriptImportResolver } from 'eslint-import-resolver-typescript'
import { defineConfig, globalIgnores } from 'eslint/config'
import importX from 'eslint-plugin-import-x'
import globals from 'globals'
import tseslint from 'typescript-eslint'

export default defineConfig([
    // 检查各云函数与 packages：runtime 与 cli 是各云函数复用的源码包，必须同口径 lint。
    // 排除构建产物（dist/、.cloudbase/）、隔离的旧产物目录、本地调试临时打包目录（.cbf/）与 node_modules。
    // __tests__ 由 typecheck（tsconfig include）与 vitest 覆盖，不施加生产代码的 eslint 规则集；
    // 提级前测试位于 __tests__/cloudbase/ 时同样不在本配置范围内，这里保持原有边界。
    globalIgnores(['node_modules/**', 'dist/**', 'dist.stale-*/**', '.cbf/**', '.cloudbase/**', '__tests__/**']),
    js.configs.recommended,
    tseslint.configs.recommendedTypeChecked,
    {
        languageOptions: {
            ecmaVersion: 'latest',
            globals: {
                ...globals.node,
            },
            parserOptions: {
                projectService: {
                    allowDefaultProject: ['*.mjs', 'scripts/*.mjs'],
                },
                tsconfigRootDir: import.meta.dirname,
            },
        },
        linterOptions: {
            noInlineConfig: true,
        },
    },
    {
        files: ['**/*.mjs'],
        extends: [tseslint.configs.disableTypeChecked],
    },
    {
        files: ['**/*.ts'],
        plugins: {
            'import-x': importX,
        },
        settings: {
            'import-x/resolver-next': [createTypeScriptImportResolver({ project: 'tsconfig.json' })],
        },
        rules: {
            // ── 代码风格 ──
            indent: ['error', 4],
            quotes: ['error', 'single'],
            semi: ['error', 'never'],
            'no-tabs': 'error',
            // ── 安全规则（核心 JS 内置规则） ──
            'no-eval': 'error',
            'no-implied-eval': 'error',
            'no-new-func': 'error',
            'no-script-url': 'error',
            // ── eslint-plugin-import-x 规则 ──
            ...importX.flatConfigs.recommended.rules,
            ...importX.flatConfigs.typescript.rules,
            'import-x/first': 'error',
            'import-x/no-duplicates': 'error',
            'import-x/newline-after-import': 'error',
            'import-x/order': [
                'error',
                {
                    groups: [
                        'builtin', // 1. 核心库 (node 内置)
                        'external', // 2. 第三方依赖 (npm 包)
                        'internal', // 3. 绝对路径导入
                        'sibling', // 4. 同级相对路径 (./)
                        'index', // 5. 索引文件
                        'type', // 6. 类型导入
                    ],
                    'newlines-between': 'never',
                    alphabetize: { order: 'asc', caseInsensitive: true },
                    distinctGroup: false,
                },
            ],
            '@typescript-eslint/no-explicit-any': 'error',
            '@typescript-eslint/consistent-type-imports': 'error',
            '@typescript-eslint/explicit-function-return-type': 'error',
            '@typescript-eslint/naming-convention': [
                'error',
                {
                    selector: 'default',
                    format: ['camelCase', 'PascalCase'],
                    leadingUnderscore: 'allow',
                    trailingUnderscore: 'allow',
                },
                {
                    selector: 'variable',
                    format: ['camelCase', 'PascalCase', 'UPPER_CASE'],
                    types: ['boolean'],
                    modifiers: ['unused'],
                },
                {
                    selector: 'variable',
                    format: ['camelCase', 'PascalCase', 'UPPER_CASE'],
                },
                {
                    selector: 'variable',
                    types: ['boolean'],
                    format: ['camelCase', 'PascalCase'],
                    prefix: ['is', 'should', 'has', 'can', 'did', 'will'],
                },
                {
                    selector: 'typeLike',
                    format: ['PascalCase'],
                },
                {
                    selector: 'interface',
                    format: ['PascalCase'],
                    custom: { regex: '^I[A-Z]', match: false },
                },
                {
                    selector: 'enumMember',
                    format: ['UPPER_CASE'],
                },
                {
                    selector: 'function',
                    format: ['camelCase', 'PascalCase'],
                },
                {
                    selector: 'memberLike',
                    format: ['camelCase', 'snake_case', 'UPPER_CASE'],
                    leadingUnderscore: 'allowDouble',
                },
                {
                    selector: 'objectLiteralProperty',
                    format: null,
                },
                {
                    // 文档数据库的主键字段由平台约定为 _id，属外部契约，不套用项目命名规范
                    selector: 'typeProperty',
                    filter: { regex: '^_id$', match: true },
                    format: null,
                },
                {
                    // 命令注册名（如 content:update）按惯例用冒号分段，属对外契约而非代码内部命名
                    selector: 'objectLiteralMethod',
                    format: null,
                    filter: { regex: '^[a-z][a-z0-9-]*(:[a-z][a-z0-9-]*)+$', match: true },
                },
                {
                    selector: 'typeProperty',
                    format: null,
                    filter: { regex: '^[a-z][a-z0-9_]*(:[a-z][a-z0-9_.-]*)+$', match: true },
                },
            ],
            '@typescript-eslint/no-unused-vars': [
                'error',
                {
                    argsIgnorePattern: '^_',
                    varsIgnorePattern: '^_',
                    caughtErrorsIgnorePattern: '^_',
                    destructuredArrayIgnorePattern: '^_',
                    ignoreRestSiblings: true,
                },
            ],
        },
    },
    {
        files: ['**/*.mjs'],
        rules: {
            // ── 代码风格 ──
            indent: ['error', 4],
            quotes: ['error', 'single'],
            semi: ['error', 'never'],
            'no-tabs': 'error',
            // ── 安全规则（核心 JS 内置规则） ──
            'no-eval': 'error',
            'no-implied-eval': 'error',
            'no-new-func': 'error',
            'no-script-url': 'error',
        },
    },
    {
        // 声明文件中的类型属性可能直接映射外部接口或生成产物（含冒号、连字符），放宽命名约束
        files: ['**/*.d.ts'],
        rules: {
            '@typescript-eslint/naming-convention': ['error', { selector: 'typeProperty', format: null }],
        },
    },
    {
        // 云函数与中间件禁止直接读环境变量：前者统一经 lib/config.ts 收口，后者由调用方注入；
        // cloudsdkone 的 NODE_ENV 判定与 scripts/ 运维脚本属既定例外，不纳入本规则
        files: ['cloudfunctions/**/*.ts', 'packages/runtime/src/**/*.ts', 'packages/device-auth/src/**/*.ts'],
        ignores: ['cloudfunctions/*/lib/config.ts'],
        rules: {
            'no-restricted-syntax': [
                'error',
                {
                    selector: "MemberExpression[object.name='process'][property.name='env']",
                    message: '禁止直接读取 process.env：云函数配置统一经 lib/config.ts 收口，中间件配置由调用方注入',
                },
            ],
        },
    },
    prettier,
])

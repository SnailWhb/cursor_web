# LLM 输出结构校验工具

本仓库包含一个基于 Vite + React + TypeScript 构建的前端应用，用于快速定义 Pydantic 模型、编写 Prompt，并校验 LLM 的结构化输出。

## 使用方式

```bash
cd webapp
npm install
npm run dev
```

## 功能亮点

- 动态字段编辑器：支持字符串、数字、布尔、对象与数组类型，可添加多层嵌套。
- Prompt / 输出编辑：可实时修改 Prompt 与 LLM 返回内容。
- 实时校验：解析 JSON 输出并对照模型校验，给出详细错误提示。
- 结构预览：自动生成 Pydantic 代码片段与 JSON Schema。
- 模版管理：在浏览器本地保存多套模型结构，随时载入。

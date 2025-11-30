import { useEffect, useMemo, useState } from 'react'
import './App.css'

type FieldType = 'string' | 'integer' | 'float' | 'boolean' | 'object' | 'array'

interface FieldNode {
  id: string
  name: string
  type: FieldType
  required: boolean
  description: string
  children?: FieldNode[]
  itemType?: FieldType
}

interface SavedStructure {
  id: string
  name: string
  updatedAt: number
  payload: {
    modelName: string
    llmModel: string
    prompt: string
    fields: FieldNode[]
    output: string
  }
}

const STORAGE_KEY = 'llm-output-structures'

const generateId = () => {
  if (typeof crypto !== 'undefined' && 'randomUUID' in crypto) {
    return crypto.randomUUID()
  }
  return Math.random().toString(36).slice(2, 10)
}

const createField = (name = 'field'): FieldNode => ({
  id: generateId(),
  name,
  type: 'string',
  required: true,
  description: '',
})

const defaultFields: FieldNode[] = [
  { ...createField('title'), description: '摘要标题' },
  { ...createField('confidence'), type: 'float', description: '置信度 0-1' },
]

const defaultPrompt = `你是一个严谨的数据提取助手，请从用户输入中提取关键信息并严格按照Pydantic模型输出。`

const defaultOutput = `{
  "title": "示例标题",
  "confidence": 0.92
}`

type ValidationState =
  | { status: 'idle'; message: string; errors: string[] }
  | { status: 'invalid_json'; message: string; errors: string[] }
  | { status: 'schema_mismatch'; message: string; errors: string[] }
  | { status: 'valid'; message: string; errors: string[] }

const fieldLabelMap: Record<FieldType, string> = {
  string: '字符串',
  integer: '整数',
  float: '浮点数',
  boolean: '布尔',
  object: '对象',
  array: '数组',
}

const cloneFields = (fields: FieldNode[]) => JSON.parse(JSON.stringify(fields)) as FieldNode[]

const ensureChildren = (field: FieldNode) => field.children ?? []

const updateFieldById = (
  nodes: FieldNode[],
  id: string,
  updater: (node: FieldNode) => FieldNode,
): FieldNode[] =>
  nodes.map((node) => {
    if (node.id === id) {
      return updater({ ...node })
    }
    if (node.children) {
      return { ...node, children: updateFieldById(node.children, id, updater) }
    }
    return node
  })

const addFieldToParent = (nodes: FieldNode[], parentId: string | null, newField: FieldNode): FieldNode[] => {
  if (!parentId) {
    return [...nodes, newField]
  }
  return nodes.map((node) => {
    if (node.id === parentId) {
      const nextChildren = [...ensureChildren(node), newField]
      return { ...node, children: nextChildren }
    }
    if (node.children) {
      return { ...node, children: addFieldToParent(node.children, parentId, newField) }
    }
    return node
  })
}

const removeFieldById = (nodes: FieldNode[], id: string): FieldNode[] =>
  nodes
    .filter((node) => node.id !== id)
    .map((node) => (node.children ? { ...node, children: removeFieldById(node.children, id) } : node))

const fieldTypeToPython = (field: FieldNode): string => {
  switch (field.type) {
    case 'string':
      return 'str'
    case 'integer':
      return 'int'
    case 'float':
      return 'float'
    case 'boolean':
      return 'bool'
    case 'object':
      return 'dict'
    case 'array': {
      const item = field.itemType ?? 'string'
      const inner = fieldTypeToPython({ ...field, type: item })
      return `List[${inner}]`
    }
    default:
      return 'str'
  }
}

const buildSchemaObject = (fields: FieldNode[]) => {
  const properties: Record<string, unknown> = {}
  const required: string[] = []

  fields.forEach((field) => {
    const schema: Record<string, unknown> = {}
    switch (field.type) {
      case 'string':
        schema.type = 'string'
        break
      case 'integer':
        schema.type = 'integer'
        break
      case 'float':
        schema.type = 'number'
        break
      case 'boolean':
        schema.type = 'boolean'
        break
      case 'object': {
        const childSchema = buildSchemaObject(field.children ?? [])
        schema.type = 'object'
        schema.properties = childSchema.properties
        schema.required = childSchema.required
        break
      }
      case 'array': {
        schema.type = 'array'
        const itemType = field.itemType ?? 'string'
        if (itemType === 'object') {
          const childSchema = buildSchemaObject(field.children ?? [])
          schema.items = {
            type: 'object',
            properties: childSchema.properties,
            required: childSchema.required,
          }
        } else {
          schema.items = { type: itemType === 'float' ? 'number' : itemType }
        }
        break
      }
      default:
        schema.type = 'string'
    }

    if (field.description) {
      schema.description = field.description
    }
    properties[field.name || 'field'] = schema
    if (field.required) {
      required.push(field.name || 'field')
    }
  })

  return { type: 'object', properties, required }
}

const validateFieldValue = (value: unknown, field: FieldNode, path: string): string[] => {
  const errors: string[] = []
  const currentPath = `${path}.${field.name || 'field'}`

  const assertType = (condition: boolean, message: string) => {
    if (!condition) {
      errors.push(`${currentPath}: ${message}`)
    }
  }

  switch (field.type) {
    case 'string':
      assertType(typeof value === 'string', '需要字符串')
      break
    case 'integer':
      assertType(Number.isInteger(value), '需要整数')
      break
    case 'float':
      assertType(typeof value === 'number', '需要数字')
      break
    case 'boolean':
      assertType(typeof value === 'boolean', '需要布尔值')
      break
    case 'object':
      assertType(typeof value === 'object' && value !== null && !Array.isArray(value), '需要对象')
      if (typeof value === 'object' && value !== null && !Array.isArray(value)) {
        errors.push(...validateAgainstFields(value as Record<string, unknown>, field.children ?? [], currentPath))
      }
      break
    case 'array':
      assertType(Array.isArray(value), '需要数组')
      if (Array.isArray(value)) {
        const itemType = field.itemType ?? 'string'
        value.forEach((item, index) => {
          if (itemType === 'object') {
            errors.push(
              ...validateAgainstFields(item as Record<string, unknown>, field.children ?? [], `${currentPath}[${index}]`),
            )
          } else {
            errors.push(
              ...validateFieldValue(
                item,
                {
                  ...field,
                  type: itemType,
                  name: `[${index}]`,
                  children: undefined,
                },
                currentPath,
              ),
            )
          }
        })
      }
      break
    default:
  }

  return errors
}

const validateAgainstFields = (
  data: Record<string, unknown>,
  fields: FieldNode[],
  path = 'root',
): string[] => {
  const errors: string[] = []

  fields.forEach((field) => {
    const value = data[field.name]
    const currentPath = `${path}.${field.name}`

    if (value === undefined || value === null) {
      if (field.required) {
        errors.push(`${currentPath}: 缺少必填字段`)
      }
      return
    }

    errors.push(...validateFieldValue(value, field, path))
  })

  return errors
}

const treeHasArray = (nodes: FieldNode[]): boolean =>
  nodes.some((field) => field.type === 'array' || (field.children ? treeHasArray(field.children) : false))

function App() {
  const [modelName, setModelName] = useState('OutputModel')
  const [llmModel, setLlmModel] = useState('gpt-4o-mini')
  const [prompt, setPrompt] = useState(defaultPrompt)
  const [output, setOutput] = useState(defaultOutput)
  const [fields, setFields] = useState<FieldNode[]>(defaultFields)
  const [structureName, setStructureName] = useState('')
  const [savedStructures, setSavedStructures] = useState<SavedStructure[]>([])

  useEffect(() => {
    if (typeof window === 'undefined') return
    try {
      const raw = window.localStorage.getItem(STORAGE_KEY)
      if (raw) {
        const parsed = JSON.parse(raw) as SavedStructure[]
        setSavedStructures(parsed)
      }
    } catch (error) {
      console.error('无法读取已保存结构', error)
    }
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined') return
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(savedStructures))
  }, [savedStructures])

  const validationResult: ValidationState = useMemo(() => {
    if (!output.trim()) {
      return { status: 'idle', message: '粘贴或生成LLM输出后即可校验', errors: [] }
    }

    try {
      const parsed = JSON.parse(output)
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return { status: 'invalid_json', message: '输出必须是JSON对象', errors: [] }
      }
      const errors = validateAgainstFields(parsed as Record<string, unknown>, fields)
      if (errors.length) {
        return { status: 'schema_mismatch', message: '存在不匹配字段', errors }
      }
      return { status: 'valid', message: '结构完全匹配', errors: [] }
    } catch (error) {
      return { status: 'invalid_json', message: '输出不是合法JSON', errors: [(error as Error).message] }
    }
  }, [output, fields])

  const schemaPreview = useMemo(() => buildSchemaObject(fields), [fields])

  const pythonPreview = useMemo(() => {
    const needsOptional = fields.some((field) => !field.required)
    const needsList = treeHasArray(fields)
    const typingImports: string[] = []
    if (needsList) typingImports.push('List')
    if (needsOptional) typingImports.push('Optional')

    const lines: string[] = []
    if (typingImports.length) {
      lines.push(`from typing import ${typingImports.join(', ')}`)
    }
    lines.push('from pydantic import BaseModel', '', `class ${modelName || 'OutputModel'}(BaseModel):`)
    if (!fields.length) {
      lines.push('    pass')
      return lines.join('\n')
    }

    fields.forEach((field) => {
      const typeString = fieldTypeToPython(field)
      const finalType = field.required ? typeString : `Optional[${typeString}]`
      const comment = field.description ? `  # ${field.description}` : ''
      lines.push(`    ${field.name || 'field'}: ${finalType}${comment}`)
    })
    return lines.join('\n')
  }, [fields, modelName])

  const handleAddField = (parentId: string | null = null) => {
    const newField = createField(parentId ? 'child' : `field_${fields.length + 1}`)
    setFields((prev) => addFieldToParent(prev, parentId, newField))
  }

  const handleFieldChange = (id: string, partial: Partial<FieldNode>) => {
    setFields((prev) =>
      updateFieldById(prev, id, (node) => {
        let next: FieldNode = { ...node, ...partial }

        if (partial.type && partial.type !== node.type) {
          if (partial.type === 'object') {
            next = { ...next, children: node.children ?? [createField('child')], itemType: undefined }
          } else if (partial.type === 'array') {
            const nextItem = node.itemType ?? 'string'
            next = {
              ...next,
              itemType: nextItem,
              children: nextItem === 'object' ? node.children ?? [createField('item')] : undefined,
            }
          } else {
            next = { ...next, children: undefined, itemType: undefined }
          }
        }

        if (partial.itemType && (next.type === 'array' || partial.type === 'array')) {
          next = {
            ...next,
            itemType: partial.itemType,
            children: partial.itemType === 'object' ? next.children ?? [createField('item')] : undefined,
          }
        }

        return next
      }),
    )
  }

  const handleDeleteField = (id: string) => {
    setFields((prev) => removeFieldById(prev, id))
  }

  const handleSaveStructure = () => {
    const trimmedName = structureName.trim()
    if (!trimmedName) return
    const snapshot = cloneFields(fields)
    const payload: SavedStructure = {
      id: generateId(),
      name: trimmedName,
      updatedAt: Date.now(),
      payload: { modelName, llmModel, prompt, fields: snapshot, output },
    }

    setSavedStructures((prev) => {
      const existingIndex = prev.findIndex((item) => item.name === trimmedName)
      if (existingIndex >= 0) {
        const next = [...prev]
        next[existingIndex] = { ...payload, id: prev[existingIndex].id }
        return next
      }
      return [payload, ...prev]
    })
    setStructureName('')
  }

  const loadStructure = (structure: SavedStructure) => {
    setModelName(structure.payload.modelName)
    setLlmModel(structure.payload.llmModel)
    setPrompt(structure.payload.prompt)
    setFields(cloneFields(structure.payload.fields))
    setOutput(structure.payload.output)
  }

  const deleteStructure = (id: string) => {
    setSavedStructures((prev) => prev.filter((item) => item.id !== id))
  }

  const renderFields = (nodes: FieldNode[], depth = 0) =>
    nodes.map((field) => (
      <div className="field-card" key={field.id} style={{ marginLeft: depth * 16 }}>
        <div className="field-row">
          <input
            className="field-input"
            value={field.name}
            onChange={(event) => handleFieldChange(field.id, { name: event.target.value })}
            placeholder="字段名"
          />
          <select
            className="field-select"
            value={field.type}
            onChange={(event) => handleFieldChange(field.id, { type: event.target.value as FieldType })}
          >
            {Object.entries(fieldLabelMap).map(([value, label]) => (
              <option key={value} value={value}>
                {label}
              </option>
            ))}
          </select>
          {field.type === 'array' && (
            <select
              className="field-select"
              value={field.itemType ?? 'string'}
              onChange={(event) => handleFieldChange(field.id, { itemType: event.target.value as FieldType })}
            >
              {['string', 'integer', 'float', 'boolean', 'object'].map((value) => (
                <option key={value} value={value}>
                  {fieldLabelMap[value as FieldType]}
                </option>
              ))}
            </select>
          )}
          <label className="field-required">
            <input
              type="checkbox"
              checked={field.required}
              onChange={(event) => handleFieldChange(field.id, { required: event.target.checked })}
            />
            必填
          </label>
          <button type="button" className="ghost danger" onClick={() => handleDeleteField(field.id)}>
            删除
          </button>
        </div>
        <input
          className="field-description"
          value={field.description}
          onChange={(event) => handleFieldChange(field.id, { description: event.target.value })}
          placeholder="字段描述，便于后续提示"
        />

        {field.type === 'object' && (
          <div className="field-children">
            <div className="field-children-header">
              <span>对象字段</span>
              <button type="button" className="ghost" onClick={() => handleAddField(field.id)}>
                + 子字段
              </button>
            </div>
            {field.children && field.children.length ? (
              renderFields(field.children, depth + 1)
            ) : (
              <p className="empty">暂无字段</p>
            )}
          </div>
        )}

        {field.type === 'array' && field.itemType === 'object' && (
          <div className="field-children">
            <div className="field-children-header">
              <span>数组元素字段</span>
              <button type="button" className="ghost" onClick={() => handleAddField(field.id)}>
                + 子字段
              </button>
            </div>
            {field.children && field.children.length ? (
              renderFields(field.children, depth + 1)
            ) : (
              <p className="empty">数组元素结构为空</p>
            )}
          </div>
        )}
      </div>
    ))

  return (
    <div className="app">
      <header className="app-header">
        <div>
          <p className="app-eyebrow">LLM 输出检查工具</p>
          <h1>自定义 Pydantic 结构、Prompt 与校验</h1>
          <p className="app-desc">
            定义结构化输出规范，快速调试不同模型与提示词，确保生成内容满足 Pydantic 要求。
          </p>
        </div>
        <div className="header-actions">
          <label className="inline-field">
            <span>LLM 模型</span>
            <input value={llmModel} onChange={(event) => setLlmModel(event.target.value)} />
          </label>
          <label className="inline-field">
            <span>模型类名</span>
            <input value={modelName} onChange={(event) => setModelName(event.target.value)} />
          </label>
        </div>
      </header>

      <main className="grid">
        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>输出模型</h2>
              <p>建立 Pydantic 字段及层级，实时获得校验和代码预览。</p>
            </div>
            <button type="button" onClick={() => handleAddField(null)}>
              + 新增字段
            </button>
          </div>
          <div>{fields.length ? renderFields(fields) : <p className="empty">还没有任何字段，点击右上角新增。</p>}</div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Prompt</h2>
              <p>描述提取规则、返回格式、禁止事项等。</p>
            </div>
          </div>
          <textarea rows={12} value={prompt} onChange={(event) => setPrompt(event.target.value)} />
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>LLM 输出</h2>
              <p>粘贴模型响应或手动编辑，实时校验结构。</p>
            </div>
          </div>
          <textarea rows={12} value={output} onChange={(event) => setOutput(event.target.value)} />
          <div className={`validation ${validationResult.status}`}>
            <strong>{validationResult.message}</strong>
            {validationResult.errors.length > 0 && (
              <ul>
                {validationResult.errors.map((error) => (
                  <li key={error}>{error}</li>
                ))}
              </ul>
            )}
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>Pydantic 预览</h2>
              <p>复制到后端即可同步结构定义。</p>
            </div>
          </div>
          <pre className="code-block">{pythonPreview}</pre>
          <div className="panel-subsection">
            <h3>JSON Schema</h3>
            <pre className="code-block">{JSON.stringify(schemaPreview, null, 2)}</pre>
          </div>
        </section>

        <section className="panel">
          <div className="panel-header">
            <div>
              <h2>保存结构</h2>
              <p>记录不同场景的提示与模型设置，快速切换。</p>
            </div>
          </div>
          <div className="save-row">
            <input
              value={structureName}
              onChange={(event) => setStructureName(event.target.value)}
              placeholder="结构名称，如：资讯提取"
            />
            <button type="button" onClick={handleSaveStructure}>
              保存
            </button>
          </div>
          <div className="saved-list">
            {savedStructures.length === 0 && <p className="empty">目前还没有保存的结构。</p>}
            {savedStructures.map((item) => (
              <div className="saved-item" key={item.id}>
                <div>
                  <strong>{item.name}</strong>
                  <p>{new Date(item.updatedAt).toLocaleString()}</p>
                </div>
                <div className="saved-actions">
                  <button type="button" className="ghost" onClick={() => loadStructure(item)}>
                    载入
                  </button>
                  <button type="button" className="ghost danger" onClick={() => deleteStructure(item.id)}>
                    删除
                  </button>
                </div>
              </div>
            ))}
          </div>
        </section>
      </main>
    </div>
  )
}

export default App

/**
 * G7 共享类型（批次5 重写）
 *
 * 单独成文件：pipeline / orchestrator / routes 三方共用，避免互相 import 形成环。
 * 只含类型与常量，零运行时逻辑。
 *
 * @module privhub-svc-storage/storeops/types
 */

/** 搬移形态：解密成明文 / 加密成密文 / 保持源形态。 */
export type TransformMode = 'decrypt' | 'encrypt' | 'keep'

/** 六原子链的动作名（I4 jobAtom 的 action；也是断点续跑的步键）。 */
export const ATOMS = {
  read: 'g7:read',
  transform: 'g7:transform',
  alloc: 'g7:alloc',
  write: 'g7:write',
  delete: 'g7:delete',
  repoint: 'g7:repoint',
} as const

export type AtomAction = typeof ATOMS[keyof typeof ATOMS]

/** 六步的固定顺序（断点续跑据此判断「下一步」）。 */
export const ATOM_ORDER: readonly AtomAction[] = [
  ATOMS.read, ATOMS.transform, ATOMS.alloc, ATOMS.write, ATOMS.delete, ATOMS.repoint,
]

/** 源条目快照（候选筛选后冻结，流水线不再读可变索引条目）。 */
export interface SourceSnapshot {
  id: string
  snowflakeId: string
  project: string
  virtualPath: string
  ext: string
  physicalId: string | null
  source: 'pool' | 'legacy'
  volumeId: string | null
  mtime: number
  /** 盘上真实源路径（自愈后）。 */
  sourcePath: string
  /** 源是否密文。 */
  sourceEncrypted: boolean
  /** 源文件明文长度。 */
  plainSize: number
}

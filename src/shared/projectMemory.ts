/**
 * 项目级记忆（`~/.mir/project-memory/<slug>-<hash8>.md`）的共享常量。
 *
 * 主进程写入的文件标题（`src/main/assistant/projectMemory.ts`）与渲染进程记忆编辑弹窗
 * 「快速追加」写进草稿的标题必须是同一个字符串，否则空草稿追加出来的标题会是全局记忆的
 * `# Mirai Memory`，与磁盘上的项目记忆文件标题不一致。放共享层避免两边各写一份字面量漂移。
 */

/** 项目记忆文件标题行（与 `memory.ts` 的 header 约定一致：值末尾带一个换行） */
export const PROJECT_MEMORY_HEADER = '# Mirai Project Memory\n'

/** 空草稿快速追加时写入的「标题 + 空行」 */
export const PROJECT_MEMORY_DOC_HEADER = `${PROJECT_MEMORY_HEADER}\n`

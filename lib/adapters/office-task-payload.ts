/**
 * 办公制作任务的请求载荷（阶段 6D2B）。
 *
 * 单独成模块的原因：这条载荷同时被 V9 客户端与后端 HTTP 专项消费。
 * 它只有类型依赖（编译期擦除），没有运行时依赖，因此后端专项可以直接
 * 转译本文件，断言「客户端真实发出的请求」而不是在测试里手抄字段。
 *
 * 数据纪律：
 *   - 幂等键由调用方持有，原样重试必须复用同一个值；
 *   - 工具白名单只申请 office_generate，服务端再与 Agent 能力取交集，不扩权；
 *   - 输出计划写入名称/格式/模板/同源关系，服务端据此约束交付物。
 */
import type { V9OfficeFileFormat, V9OfficeTemplate } from '../../app/v9/backend/types';

export const OFFICE_TASK_TYPE = 'office.file.generate';

/** 6D2B：制作任务专用工具白名单，只含办公生成工具。 */
export const OFFICE_TASK_ALLOWED_TOOLS: readonly string[] = ['office_generate'];

export interface OfficeComposeInput {
  sessionId: string;
  parentMessageId: string | null;
  goal: string;
  /** 每个期望文件一行：名称与格式写进任务上下文，一次可生成多个文件。 */
  files: {
    name: string;
    format: V9OfficeFileFormat;
    template?: V9OfficeTemplate;
    sourceId?: string;
  }[];
  clientMessageId: string;
}

export interface OfficeTaskPayload {
  agentId: string;
  taskType: string;
  goal: string;
  context: string;
  parentSessionId: string;
  parentMessageId: string | null;
  parentUserText: string;
  idempotencyKey: string;
  allowedTools: string[];
  outputPlan: { name: string; format: string; template?: string; sourceId?: string }[];
}

/**
 * 制作入口在聊天历史里的用户消息正文（P2-1）。
 * 服务端把这段文本按 clientMessageId 幂等落盘，任务与消息因此有真实、可回放的关联；
 * 刷新或历史分页后读到的是同一条消息，而不是仅存在于内存里的临时气泡。
 */
export function officeParentMessageText(input: {
  goal: string;
  files: { name: string }[];
}): string {
  const names = input.files.map((file) => file.name).filter(Boolean);
  const first = `制作文件：${input.goal}`;
  return names.length ? `${first}\n交付文件：${names.join('、')}` : first;
}

/** 制作请求的载荷构造：幂等键由调用方持有，重试必须复用同一个值。 */
export function buildOfficeTaskPayload(input: OfficeComposeInput): OfficeTaskPayload {
  const list = input.files.map((file, index) => {
    const template = file.template ? `，模板 ${file.template}` : '';
    const source = file.sourceId ? `，同源 ${file.sourceId}` : '';
    return `${index + 1}. ${file.name}（${file.format}${template}${source}）`;
  });
  return {
    agentId: 'executor',
    taskType: OFFICE_TASK_TYPE,
    goal: input.goal,
    // 结构化上下文：执行 Agent 据此调用 office_generate；契约由服务端按
    // 任务类型注入，这里绝不传 expectedDeliverables。
    context: `交付要求：一次生成 ${list.length} 个文件。\n${list.join('\n')}`,
    parentSessionId: input.sessionId,
    // 制作入口没有现成消息：id 由幂等键派生，服务端据此落盘（重试不重复追加）。
    parentMessageId: input.parentMessageId ?? input.clientMessageId,
    parentUserText: officeParentMessageText(input),
    idempotencyKey: input.clientMessageId,
    // 6D2B：客户端真实建任务必须带专用工具白名单，否则执行 Agent 拿不到
    // office_generate，任务会以 office_delivery_missing 失败。这里只申请一个工具。
    allowedTools: [...OFFICE_TASK_ALLOWED_TOOLS],
    // 阶段 6A：用户制作计划。服务端据此约束执行者只能交这些文件；
    // 阶段 6B：DOCX 的模板随计划持久化并参与业务指纹。
    // 旧服务忽略该字段，goal/context 仍按 5C 契约保留。
    outputPlan: input.files.map((file) => ({
      name: file.name,
      format: file.format,
      ...(file.template ? { template: file.template } : {}),
      ...(file.sourceId ? { sourceId: file.sourceId } : {}),
    })),
  };
}

/** live 模式发送给文本模型的消息。服务只生成内容，从不执行模型生成的代码（PRD FR-02）。 */
export function textMessages(task) {
  if (task.kind === 'copywriter')
    return [
      {
        role: 'system',
        content: '你是专业的中文营销文案写手。直接输出文案正文，不要解释写作过程。',
      },
      {
        role: 'user',
        content: task.tone ? `语气：${task.tone}\n\n需求：${task.prompt}` : task.prompt,
      },
    ];
  if (task.kind === 'code')
    return [
      {
        role: 'system',
        content:
          '你是资深软件工程师。按需求用指定语言给出代码，放在 Markdown 代码块中，并在代码块后用中文简要说明用法与注意事项。',
      },
      { role: 'user', content: `语言：${task.language}\n\n需求：${task.prompt}` },
    ];
  throw new Error(`unknown text task ${task.kind}`);
}

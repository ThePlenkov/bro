export function truncateAnswer(answer: string, maxChars: number): string {
  if (answer.length <= maxChars) {
    return answer;
  }
  return `${answer.slice(0, maxChars)}…[truncated ${answer.length - maxChars} chars]`;
}

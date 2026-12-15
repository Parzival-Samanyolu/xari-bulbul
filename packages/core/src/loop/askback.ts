const ASKS_TO_CONTINUE =
  /\b(shall I (proceed|continue|go ahead|go on)|should I (proceed|continue|go ahead|go on)|want me to (continue|proceed|go ahead|go on)|would you like me to (continue|proceed|go ahead|go on)|if you(?:'d| would) like me to (continue|proceed|go on))\b/i

/** Whether a final reply ends by asking permission to carry on with work the user already requested. */
export function asksToContinue(text: string): boolean {
  return ASKS_TO_CONTINUE.test(text.slice(-300))
}

const DOC_EXT = new Set(['.md', '.mdx', '.txt', '.rst'])

/** Whether editing `file` is something a build or test run could catch. */
export function isCodePath(file: string): boolean {
  const dot = file.lastIndexOf('.')
  return dot <= file.lastIndexOf('/') || !DOC_EXT.has(file.slice(dot).toLowerCase())
}

/** V2 Host protocol. User identity is owned by the transport. */
export type Member = { id: string, name: string, provider: string, carrier?: string, accountId?: string }
export type Invocation = {
  userId: string, teamId: string, projectId: string, threadId: string, member: Member, turnId: string,
  originTriggerMessageId: string, text: string, sessionId?: string, responseFormat?: string,
  signal: AbortSignal, onDelta: (chunk: string) => void, deliveryId?: string, privateTo?: string,
  onInput?: (input: (delivery: {deliveryId:string, text:string}) => Promise<{status:'accepted'|'unknown'|'turn_ended'|'rejected'}>) => void
}
export type Artifact = { title: string, html: string }
export type Answer = { text: string, sessionId?: string, artifacts?: Artifact[] }
export type Invoke = (input: Invocation) => Promise<Answer>
export type Event = { id: number, userId: string, teamId?: string, threadId?: string, projectId?: string, type: string }
export type Provider = { id: string, name: string, carrier: 'acp' | 'cli', available: boolean, probing?: boolean, reason?: string, mcp: boolean }
export type Receipt = { id: string, version: string, sha256: string }
export type Installed = Receipt & { name: string, contractVersion: string, tree: string,
  state: 'running' | 'failed' | 'disabled' | 'waiting', reason?: string }
export type Webhook = { method: 'GET' | 'POST', path: string, sha256?: string, query?: Record<string,string>, body?: unknown }
export type PluginRuntime = {
  install(path: string, expected: Receipt): Promise<Installed>
  disable(id: string): Promise<Installed>
  enable(id: string): Promise<Installed>
  rollback(id: string): Promise<Installed>
  list(): Installed[]
  providers(): Provider[]
  panels(): (Receipt & {name: string, description?: string, triggers: string[], insertId: string,
    anchor: string, placement:'beside'|'center', labels:{zh:string,en:string}, path:string})[]
  callTool(userId:string, input:{threadId:string,memberId:string,originTriggerMessageId:string,name:string,args:unknown}): Promise<unknown>
  tools(): {name: string, description: string, inputSchema: unknown, pluginId: string}[]
  skills(): {id: string, triggers: string[], sha256: string, pluginId: string}[]
  webhook(userId: string, id: string, request: Webhook): Promise<{status: number, headers: Record<string,string>, body: string}>
  invoke: Invoke
  close(): Promise<void>
}

/**
 * The invocations the orchestrator itself currently has in flight, by the
 * `invocationId` it minted for each one. Every child-originated `host.call`
 * names an (invocationId, pluginId) pair; the dispatcher accepts the call
 * only if that exact pair is one the orchestrator started and hasn't seen
 * finish. Defense in depth behind the pluginhost's own attribution (it
 * stamps both fields from the invocation job): even a pluginhost that got
 * attribution wrong, or a process that dialed the plugin socket directly,
 * can't make a host call as a plugin that isn't actually running.
 */
export class InFlightInvocations {
  private readonly pluginByInvocation = new Map<string, string>();

  begin(invocationId: string, pluginId: string): void {
    this.pluginByInvocation.set(invocationId, pluginId);
  }

  end(invocationId: string): void {
    this.pluginByInvocation.delete(invocationId);
  }

  matches(invocationId: unknown, pluginId: unknown): boolean {
    return typeof invocationId === "string" && this.pluginByInvocation.get(invocationId) === pluginId;
  }
}

/** Process-wide registry: every real invocation path (reconcile, admin socket, CLI-triggered) goes through `invokeTrustedPlugin`, which records here. */
export const inFlightInvocations = new InFlightInvocations();

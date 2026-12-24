// A forced resubscription triggers a full snapshot. Skip it only if the same
// single host was subscribed for the entire read and no live update raced it.
export class MobileStartupStream {
  private ready = false;
  private revision = 0;
  private notify = new Set<() => void>();

  readonly hostId: string;

  constructor(hostId: string) {
    this.hostId = hostId;
  }

  setReady(ready: boolean) {
    this.ready = ready;
    this.changed();
    for (const wake of this.notify) wake();
  }

  changed() {
    this.revision++;
  }

  handlers(resync: () => void) {
    return {
      onReady: () => this.setReady(true),
      onDisconnect: () => this.setReady(false),
      onReconnect: () => {
        this.setReady(true);
        resync();
      },
      onResync: () => {
        this.changed();
        resync();
      },
      // These updates affect the snapshot without going through the mobile
      // topic_updated or ui_style_changed handlers.
      onTopicsReordered: () => this.changed(),
      onUserProfileUpdated: () => this.changed(),
    };
  }

  async beforeRead(timeoutMs = 1000): Promise<number | null> {
    // If the event stream is slow, proceed with the normal HTTP load and
    // keep the existing reconnect path. Never block startup on SSE.
    if (!this.ready) {
      await new Promise<void>((resolve) => {
        const wake = () => {
          clearTimeout(timer);
          this.notify.delete(wake);
          resolve();
        };
        const timer = setTimeout(wake, timeoutMs);
        this.notify.add(wake);
      });
    }
    return this.ready ? this.revision : null;
  }

  coversRead(revision: number | null, current: MobileStartupStream | null, hostCount: number) {
    return current === this && hostCount === 1 && this.ready && this.revision === revision;
  }
}

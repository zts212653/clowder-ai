import { lazy, Suspense, useSyncExternalStore } from "react";
import {
  closeIcedAmericanoEasterEgg,
  getIcedAmericanoState,
  subscribeIcedAmericanoState,
} from "../lib/icedAmericanoEasterEgg";

const IcedAmericanoEasterEgg = lazy(() =>
  import("./IcedAmericanoEasterEgg").then((m) => ({
    default: m.IcedAmericanoEasterEgg,
  })),
);

export function IcedAmericanoHost() {
  const state = useSyncExternalStore(
    subscribeIcedAmericanoState,
    getIcedAmericanoState,
    getIcedAmericanoState,
  );
  if (!state.open) return null;
  return (
    <Suspense fallback={null}>
      <IcedAmericanoEasterEgg session={state.session} onClose={closeIcedAmericanoEasterEgg} />
    </Suspense>
  );
}

import type { IFeatTrajectoryStore } from './FeatTrajectoryStore.js';

type FeatTrajectoryReadSource = Pick<IFeatTrajectoryStore, 'get' | 'listFeatIds' | 'getLastCollectorTickAt'>;

export function createFeatTrajectoryReader(source: FeatTrajectoryReadSource) {
  return {
    async readCatalog() {
      const ids = await source.listFeatIds();
      const feats = [...ids].sort((a, b) => Number(a.replace(/^[Ff]/, '')) - Number(b.replace(/^[Ff]/, '')));
      // Historical collector observation time is independent of projection event timestamps.
      const lastCollectedAt = await source.getLastCollectorTickAt();
      return { feats, total: feats.length, lastCollectedAt };
    },

    readProjection(featId: string) {
      return source.get(featId);
    },
  };
}

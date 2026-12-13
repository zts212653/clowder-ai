// Packaged verbatim as an independent builtin plugin. It neither imports the
// host nor starts a native client. Failures precede the first prompt.
export const seats = [
  { id: 'queue-denied', name: '永久拒绝' },
  { id: 'queue-recover', name: '短暂故障' },
  { id: 'queue-cancel', name: '等待停止' },
];
export const pluginId = 'fixture.m33-queue';
export const version = '1.0.0';

export default {
  create() {
    return {
      start(host) {
        const actions = {};
        for (const { id } of seats) {
          let attempts = 0;
          actions[id + '.detect'] = () => ({ status: 'ready', configuredModel: 'queue-control' });
          actions[id + '.openSession'] = ({ sessionId, resume }) => {
            host.log('info', id + ':open:' + ++attempts);
            if (id === 'queue-denied') return {
              ok: false, reason: 'J4 永久拒绝', delivery: 'not_sent', disposition: 'permanent',
            };
            if (id === 'queue-cancel' || attempts === 1) return {
              ok: false, reason: 'J4 暂时不可用', delivery: 'not_sent', disposition: 'retryable',
            };
            return { ok: true, binding: { nativeSessionId: resume?.nativeSessionId || sessionId } };
          };
          actions[id + '.startTurn'] = async function* ({ initialDeliveryId }) {
            host.log('info', id + ':start:' + initialDeliveryId);
            yield { type: 'output', text: 'J4 已接收 · ' + initialDeliveryId };
            yield { type: 'done', outcome: 'completed' };
          };
          actions[id + '.cancel'] = () => {};
          actions[id + '.release'] = () => {};
        }
        return { actions };
      },
    };
  },
};

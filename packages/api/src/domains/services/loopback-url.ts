/**
 * F333 切片 T5-A: 通用服务地址归一化已下沉到 `infrastructure/service-registry`。
 * 本文件仅保留同址 re-export，避免一次性改动全部历史调用点。
 */
export * from '../../infrastructure/service-registry/loopback-url.js';

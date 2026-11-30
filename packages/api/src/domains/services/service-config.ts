/**
 * F333 切片 T5-A: 服务配置读写已下沉到 `infrastructure/service-registry`（Host
 * 基础设施，不再反向依赖 memory）。本文件仅保留同址 re-export。
 */
export * from '../../infrastructure/service-registry/service-config.js';

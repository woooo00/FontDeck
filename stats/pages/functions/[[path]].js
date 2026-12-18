/*
 * Cloudflare Pages Functions 入口：所有请求都交给 ../../src/worker.js 处理，
 * 和 Worker 版共用同一份接口代码（D1 绑定名都是 DB）。
 */
import worker from "../../src/worker.js";

export const onRequest = (context) => worker.fetch(context.request, context.env);
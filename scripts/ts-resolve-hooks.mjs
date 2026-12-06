// 讓 node 測試能載入 src/ 裡「不寫副檔名」的 TypeScript 相對匯入（與 Vite 的解析方式一致）
export async function resolve(specifier, context, next) {
  try {
    return await next(specifier, context)
  } catch (e) {
    if (e?.code === 'ERR_MODULE_NOT_FOUND' && specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) return next(specifier + '.ts', context)
    throw e
  }
}

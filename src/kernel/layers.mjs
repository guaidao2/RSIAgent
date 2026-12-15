// M1c：全局层只读接口（由 global.mjs 实现；保留本模块路径兼容 M1b 导入）。
// RSI_HOME 不存在/无账本/0 字节 → 合法空；存在则只读校验链与尾段；损坏/不兼容抛 StartupError。
export {
  loadGlobalLayer,
  readGlobalLedger,
  projectGlobalEvents,
  globalPaths,
  globalRef,
  refFromEvent,
  GLOBAL_SCHEMA,
  GLOBAL_LAYER_SCHEMA,
  ALLOWED_GLOBAL_TYPES,
} from './global.mjs';

import { globalPaths } from './global.mjs';

export function globalLedgerPath(rsiHome) {
  return globalPaths(rsiHome).ledgerFile;
}

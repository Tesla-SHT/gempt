  export const EFFORT_LABELS = {
    none: '思考：关',
    minimal: '思考：极低',
    low: '思考：低',
    medium: '思考：中',
    high: '思考：高',
    xhigh: '思考：极高',
    max: '思考：最高',
    ultra: '思考：极限',
  };

  export const SANDBOX_HINTS = {
    'read-only': '仅分析代码，禁止写入文件',
    'workspace-write': '仅允许修改当前工作区内的文件',
    'danger-full-access': '无沙箱限制，允许完整本地权限（请谨慎）',
  };

  export const EFFORT_HINTS = {
    medium: '中等思考，适合日常开发与常规修改',
    high: '高强度思考，适合跨文件排查与复杂工程',
    xhigh: '极高强度思考，适合复杂算法与核心攻坚',
    auto: '按任务复杂度调整强度。Astra 至少为高，续跑沿用原强度。',
  };

  export const EFFORT_NAMES = {
    medium: '中',
    high: '高',
    xhigh: '极高',
    auto: '智能定档',
  };

  export const SANDBOX_NAMES = {
    'read-only': '只读',
    'workspace-write': '工作区',
    'danger-full-access': '全权限',
  };

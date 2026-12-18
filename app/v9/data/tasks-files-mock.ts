export interface V9RunningTask {
  id: string;
  title: string;
  agent: string;
  badge: string;
  status: string;
}

export interface V9CompletedTask {
  id: string;
  title: string;
  agent: string;
  badge: string;
  status: string;
}

export interface V9ScheduledTask {
  id: 'morning-brief' | 'daily-choices';
  time: string;
  title: string;
  enabled: boolean;
}

export const V9_RUNNING_TASK: V9RunningTask = {
  id: 'review-ui-hierarchy',
  title: '审阅界面层级',
  agent: 'Reviewer',
  badge: 'RV',
  status: '已运行 6 分钟',
};

export const V9_COMPLETED_TASK: V9CompletedTask = {
  id: 'organize-design-direction',
  title: '整理既有设计方向',
  agent: 'Researcher',
  badge: 'RS',
  status: '结果已回传',
};

export const V9_SCHEDULED_TASKS: V9ScheduledTask[] = [
  { id: 'morning-brief', time: '08:00', title: '早报摘要', enabled: true },
  { id: 'daily-choices', time: '21:30', title: '整理今天的选择', enabled: false },
];

export type V9FileType = 'MD' | 'PNG' | 'JSON' | 'FILE' | 'DIR';

export interface V9WorkspaceFile {
  id: string;
  title: string;
  type: V9FileType;
  size: string;
  date: string;
}

export const V9_WORKSPACE_FILES: V9WorkspaceFile[] = [
  { id: 'ui-polish-checklist', title: 'UI 打磨清单', type: 'MD', size: '8.4 KB', date: '11 月 27 日 14:32' },
  { id: 'design-direction', title: '设计方向', type: 'MD', size: '4.1 KB', date: '11 月 26 日 18:40' },
  { id: 'ui-screenshot', title: '界面截图', type: 'PNG', size: '248 KB', date: '11 月 24 日 21:05' },
  { id: 'release-record', title: '发布记录', type: 'JSON', size: '1.7 KB', date: '11 月 23 日 09:18' },
];

export type OverviewRunStatus = 'RUNNING' | 'INTERRUPTED' | 'SUCCEEDED' | 'FAILED' | 'UNKNOWN';

export interface OverviewRun {
  id: string;
  machine_name: string;
  numa_node: number | null;
  function_count: number;
  done_count: number;
  status: OverviewRunStatus;
  updated_at: string;
}

export interface OverviewTrendPoint {
  day: string;
  processed: number;
  optimized: number;
  failed: number;
}

export interface OverviewMetrics {
  total: number;
  processed: number;
  optimized: number;
  failed: number;
  pending: number;
  avg_speedup: number | null;
  attention: number;
  today_added: number;
}

/** 概览的筛选条件；缺省表示自动取最近一次运行。 */
export interface OverviewSelection {
  source_id: string | null;
  branch: string | null;
  machine_id: string | null;
}

export interface ProjectOverview {
  project: {
    project_id: string;
    name: string;
    category: string | null;
    source_branch: string | null;
  };
  selection: {
    source_id: string | null;
    source_name: string | null;
    source_root: string | null;
    machine_id: string | null;
  };
  machine: { name: string; status: string | null } | null;
  model: { name: string } | null;
  metrics: OverviewMetrics;
  trend: OverviewTrendPoint[];
  trend_anchor: string;
  runs: OverviewRun[];
  captured_at: string;
  warning: string | null;
}
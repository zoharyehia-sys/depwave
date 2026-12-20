export type DoctorStatus = 'ok' | 'warning' | 'error';
export type DoctorVerdict = 'safe' | 'caution' | 'unsafe';

export type DoctorCheckId = 'git' | 'workspace' | 'imports' | 'tests' | 'cache';

export interface DoctorCheck {
  id: DoctorCheckId;
  status: DoctorStatus;
  /** One line. */
  summary: string;
  /** Specifics behind the summary (unresolved imports, workspace warnings, …); empty when there's nothing to add. */
  details: string[];
}

/** Whether selective runs are advisable on this repository right now. */
export interface DoctorReport {
  verdict: DoctorVerdict;
  checks: DoctorCheck[];
}

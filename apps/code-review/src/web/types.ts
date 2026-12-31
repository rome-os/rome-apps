import type { AgentSettings } from "../lib/agent-settings.js";
import type { RomeSessionRef } from "@rome-os/app-web-sdk";
import type { TriggerAccessMode } from "../lib/trigger-access.js";

export type { TriggerAccessMode } from "../lib/trigger-access.js";

export interface RepositoryData {
  id: string;
  url: string;
  name: string;
  addedAt: string;
  /** GitHub visibility; null when unknown (GitHub not connected or lookup failed). */
  visibility?: "public" | "private" | "internal" | null;
}

export interface PRReviewData {
  id: string;
  repo: string;
  prNumber: number;
  prUrl: string;
  prTitle: string;
  prAuthor: string | null;
  headSha?: string | null;
  lensId: string | null;
  lensName: string | null;
  lensInstructions: string | null;
  status: string;
  stageHistory: string | null;
  reviewComment: string | null;
  githubCommentUrl: string | null;
  /** Verified published inline comments; body includes GitHub's severity label. */
  findings?: { path: string; line?: number | null; body: string; url: string }[];
  /** Opaque durable Rome session of the summoned review agent, when available. */
  romeSession: RomeSessionRef | null;
  startedAt: string;
  completedAt: string | null;
}

export interface PRReviewSettingsData {
  id: string;
  repo: string;
  autoReviewEnabled: boolean;
  triggerOnCreate: boolean;
  triggerOnRequest: boolean;
  triggerOnReviewRequest: boolean;
  triggerOnMention: boolean;
  triggerOnPush: boolean;
  triggerAccessMode: TriggerAccessMode;
  triggerAllowlist: string[];
  manualTriggerAllowlist: string[];
  triggerBlocklist: string[];
  mentionTriggerPhrase: string;
  summaryTriggerPhrase: string;
  agentSettings: AgentSettings;
  reviewers?: {id: string; enabled: boolean}[];
  customRules: string | null;
  projectMemory: string | null;
  webhookChannelUrl: string | null;
  githubWebhookId: string | null;
  guardianGithubLogin?: string | null;
  /** How many of the repo's GitHub events reach the app; null means the check failed. */
  eventsStatus?: "ready" | "incomplete" | "none" | null;
  /** True when every event arrives and an agent is active. */
  triggerWiringHealthy?: boolean;
  /** Same as triggerWiringHealthy. */
  autoReviewHealthy?: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface MemoryEditData {
  id: string;
  repo: string;
  taskId: string | null;
  source: string;
  sourceRef: string | null;
  actor: string;
  before: string | null;
  after: string | null;
  summary: string | null;
  createdAt: string;
}

export interface MentionTaskData {
  id: string;
  repo: string;
  surface: "pr" | "issue";
  number: number;
  headSha: string | null;
  triggerCommentId: number | null;
  intent: string;
  commentBody: string | null;
  status: string;
  stageHistory: string | null;
  resultRef: string | null;
  romeSession: RomeSessionRef | null;
  actorLogin: string | null;
  createdAt: string;
  completedAt: string | null;
}

/** Everything recorded for one repo + PR pair, both lists oldest first. */
export interface PRHistoryData {
  repo: string;
  number: number;
  title: string | null;
  author: string | null;
  url: string;
  reviews: PRReviewData[];
  tasks: MentionTaskData[];
}

/** A normalized item in the unified activity feed (review or mention task). */
export interface ActivityItem {
  kind: "review" | "mention";
  type: string;
  tag: string;
  lensName?: string | null;
  id: string;
  repo: string;
  surface: "pr" | "issue";
  number: number;
  title: string;
  intent: string | null;
  status: string;
  actor: string | null;
  url: string;
  resultUrl: string | null;
  hasSession: boolean;
  createdAt: string;
  completedAt: string | null;
}

/** Per-filter tallies for the activity tabs (plus the "all" total). */
export interface ActivityCounts {
  all: number;
  review: number;
  question: number;
  memory: number;
  "code-task": number;
}

export interface ActivityPage {
  items: ActivityItem[];
  total: number;
  counts?: ActivityCounts;
  limit: number;
  offset: number;
  hasMore: boolean;
}

/** Per-repo dashboard aggregate for the repo cards (count + last-activity + sparkline). */
export interface RepoStat {
  reviewCount: number;
  lastActivityAt: string | null;
  /** Daily review counts, oldest→newest, for the sparkline. */
  trend: number[];
}

export interface DashboardData {
  repositories: RepositoryData[];
  recentPRReviews: PRReviewData[];
  prReviewSettings: PRReviewSettingsData[];
  recentMentionTasks?: MentionTaskData[];
  /** Keyed by repo full name (owner/repo). */
  repoStats?: Record<string, RepoStat>;
  activityCounts?: ActivityCounts;
  stats: {
    totalRepos: number;
    totalPRReviews: number;
  };
}

export interface PRReviewsPage {
  reviews: PRReviewData[];
  total: number;
  limit: number;
  offset: number;
  hasMore: boolean;
}

export interface GhAuthStatus {
  loggedIn: boolean;
  login: string | null;
}

export interface GithubUserProfile {
  login: string;
  name: string | null;
  avatarUrl: string | null;
  htmlUrl: string | null;
}

export interface TriggerSettingsPayload {
  autoReview: boolean;
  triggerOnCreate: boolean;
  manualTriggerEnabled: boolean;
  triggerOnReviewRequest: boolean;
  triggerOnMention: boolean;
  triggerOnPush: boolean;
  customRules: string;
  triggerAccessMode: TriggerAccessMode;
  triggerAllowlist: string[];
  triggerBlocklist: string[];
  mentionTriggerPhrase: string;
  summaryTriggerPhrase: string;
  agentSettings?: AgentSettings;
  reviewerEnabled?: { security: boolean; "design-alternatives": boolean };
}

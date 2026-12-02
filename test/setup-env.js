import { join } from 'node:path';
import { tmpdir } from 'node:os';

// Imported first by test.js so it runs before any `dotenv/config`: the suite
// must not see a developer's .env or ambient overrides.
for (const key of Object.keys(process.env)) {
  if (/^(INTBOT_|QUALITY_|AUTO_ANSWER_)/.test(key)) delete process.env[key];
}
for (const key of [
  'CACHE_TTL_MS', 'CACHE_MIN_MS', 'CARD_TTL_MS', 'DOTENV_KEY',
  'ATLASSIAN_CONFLUENCE_API_TOKEN', 'ATLASSIAN_JIRA_API_TOKEN', 'ATLASSIAN_API_TOKEN', 'ATLASSIAN_EMAIL', 'ATLASSIAN_BASE_URL',
  'SLACK_USER_TOKEN', 'SLACK_BOT_TOKEN',
  'FEEDBACK_REVIEW_CHANNEL_ID', 'FEEDBACK_CHANNEL', 'FEEDBACK_CHANNEL_ID', 'MODERATOR_USER_IDS',
  'CLAUDE_TIMEOUT_MS', 'KNOWLEDGE_MIN_MS', 'CONVERSATION_TTL_MS', 'RATE_LIMIT_MAX', 'LOG_LEVEL',
  'WEB_SEARCH_ENABLED', 'CASES_ENABLED',
  'SNOWFLAKE_ACCOUNT_URL', 'SNOWFLAKE_TOKEN', 'SNOWFLAKE_WAREHOUSE', 'SNOWFLAKE_ROLE',
]) delete process.env[key];
process.env.DOTENV_CONFIG_PATH = join(tmpdir(), 'intbot-test-no-such-dir', '.env');

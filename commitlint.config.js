// Conventional Commits, as the history already uses: feat(town): …, fix(paperclip): …, build(deps): …
export default {
  extends: ['@commitlint/config-conventional'],
  rules: {
    // Subjects often start with a proper noun ("Paperclip backend …"): no case rule.
    'subject-case': [0],
    // Bodies quote commands, paths and URLs; long lines are fine there.
    'body-max-line-length': [0],
    'footer-max-line-length': [0],
  },
};

export const Platform = {
  OS: 'web',
  select: <T,>(obj: { web?: T; default?: T }): T | undefined => obj.web ?? obj.default,
};

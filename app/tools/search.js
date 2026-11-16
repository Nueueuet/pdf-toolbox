export default [{
  id: 'search', label: 'Search', group: 'Read',
  icon: 'M21 21l-5-5 M18 10a8 8 0 1 1-16 0 8 8 0 0 1 16 0',
  blurb: 'Search every page. Click a result to jump to the matching text.',
  panel(ctx) { return ctx.app.documentSearch.panel(ctx); },
}];

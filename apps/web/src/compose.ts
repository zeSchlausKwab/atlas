// Keep old shared links working; the client composer lives in the map workspace.
location.replace(
  new URL(`./${location.search}${location.hash || "#tab=composer"}`, location.href)
    .href,
);

create table if not exists gitlab_settings (
  viewer text primary key,
  url text not null default '',
  token text not null default '',
  ca_file text not null default '',
  proxy text not null default ''
);

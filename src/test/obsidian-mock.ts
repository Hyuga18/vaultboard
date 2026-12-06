export class TFile {
  path: string;
  basename: string;
  extension: string;
  stat = { mtime: 0, ctime: 0, size: 0 };

  constructor(path: string, extension = "md") {
    this.path = path;
    this.extension = extension;
    const slash = path.lastIndexOf("/");
    const name = slash === -1 ? path : path.slice(slash + 1);
    this.basename = name.replace(/\.[^.]+$/, "");
  }
}

export class TFolder {
  path: string;
  children: unknown[];

  constructor(path: string, children: unknown[] = []) {
    this.path = path;
    this.children = children;
  }
}

export class Component {}

export class Notice {
  message: string;
  constructor(message: string) {
    this.message = message;
  }
}

export const MarkdownRenderer = {
  render: async () => undefined,
};

export function normalizePath(p: string): string {
  return p.replace(/\/+/g, "/").replace(/^\/|\/$/g, "");
}

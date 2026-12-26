import { ExternalLink } from 'lucide-react';

export function ManageUsage() {
  return <a href="https://chatgpt.com/settings/usage" target="_blank" rel="noreferrer noopener" className="usage-link">
    管理 ChatGPT 用量<ExternalLink size={13}/>
  </a>;
}

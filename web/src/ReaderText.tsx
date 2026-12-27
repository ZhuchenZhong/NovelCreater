import { useMemo } from 'react';
import { useDesk } from './author-desk';

export function ReaderText({ body }: { body: string }) {
  const { spaced } = useDesk();
  return useMemo(() => {
    if (!spaced) return body;
    // Keep every original newline so native copy, quotes and saved offsets
    // agree. A run of blank lines is already an intentional scene break.
    return body.split(/(?<=\n)(?!\n)/u).map((part, i) => <span className="reader-paragraph" key={i}>{part}</span>);
  }, [body, spaced]);
}

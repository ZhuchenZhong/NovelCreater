import { useEffect, useState } from 'react';
import type { ImageBinding } from '../../src/images/types';
import { imagePath, imageTarget } from './image-api';
import { ImageAsset } from './ImageAsset';
import './image-studio.css';

export default function ChapterArtwork({ projectId, candidateId }: { projectId: string; candidateId: string }) {
  const [binding, setBinding] = useState<ImageBinding | null>(null);
  useEffect(() => {
    const abort = new AbortController(); setBinding(null);
    void imageTarget(projectId, { kind: 'chapter', candidateId }, abort.signal).then(value => {
      // A logical chapter slot can still point at art for an older manuscript.
      // Render only the adoption for this exact candidate version.
      if (!abort.signal.aborted && value.binding?.target.kind === 'chapter' && value.binding.target.candidateId === candidateId) setBinding(value.binding);
    }).catch(() => { /* Missing artwork does not prevent reading the manuscript. */ });
    return () => abort.abort();
  }, [projectId, candidateId]);
  return binding ? <aside className="chapter-artwork" aria-label="本章采用插图"><ImageAsset path={`${imagePath(projectId)}/${encodeURIComponent(binding.outputId)}/view`} alt="本章采用插图" downloadPath={`${imagePath(projectId)}/${encodeURIComponent(binding.outputId)}/raw`}/><p>本版稿件的采用插图</p></aside> : null;
}

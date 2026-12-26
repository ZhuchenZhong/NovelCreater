import { useId, useState } from 'react';
import { FileCheck2, FileUp } from 'lucide-react';

type FilePickerProps = {
  label: string;
  accept: string;
  hint: string;
  selection?: string;
  disabled?: boolean;
} & (
  | { multiple?: false; choose: (file: File) => void }
  | { multiple: true; choose: (files: File[]) => void }
);

// Keep the real file control over the entire surface. The browser handles the
// chooser, keyboard and OS drops. Parsing and confirmation belong to the caller.
export function FilePicker(props: FilePickerProps) {
  const { label, hint, selection, disabled } = props;
  const [dragging, setDragging] = useState(false);
  const description = useId();
  const Icon = selection ? FileCheck2 : FileUp;
  return <label className="file-picker" data-dragging={dragging && !disabled}>
    <Icon size={20} aria-hidden="true"/>
    <span className="file-action">{label}<span aria-hidden="true">或拖到这里</span></span>
    <span className="file-caption" id={description} aria-live="polite">{selection || hint}</span>
    <input type="file" aria-label={label} aria-describedby={description} multiple={props.multiple}
      accept={props.accept} disabled={disabled}
      onDragEnter={event => setDragging(event.dataTransfer.types.includes('Files'))}
      onDragLeave={() => setDragging(false)} onDrop={() => setDragging(false)}
      onChange={event => {
        const files = Array.from(event.currentTarget.files ?? []);
        event.currentTarget.value = ''; // The same file can be corrected and retried.
        if (!files.length || disabled) return;
        if (props.multiple) props.choose(files);
        else props.choose(files[0]);
      }}/>
  </label>;
}

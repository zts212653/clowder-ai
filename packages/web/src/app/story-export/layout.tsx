import '../globals.css';
import { ThemeProvider } from '@/components/ThemeProvider';

export default function StoryExportLayout({ children }: { children: React.ReactNode }) {
  return <ThemeProvider>{children}</ThemeProvider>;
}

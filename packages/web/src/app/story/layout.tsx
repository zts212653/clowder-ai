import '../globals.css';
import { ThemeProvider } from '@/components/ThemeProvider';

export default function StoryLayout({ children }: { children: React.ReactNode }) {
  return <ThemeProvider>{children}</ThemeProvider>;
}

import type { ReactElement } from 'react';
import { Button } from 'react-native';
import { AssistantButton, ScreenContextProvider, openAIChatModel, useAssistant } from '../src';
import { deviceVoice } from './voice-adapters';

const assistant = {
  greeting: 'Hi! How can I help?',
  voice: deviceVoice({ locale: 'en-US' }),
  // The voice assistant backend (backend/): it holds the keys and picks the provider from `model`.
  model: openAIChatModel({ endpoint: 'https://api.example.com/chat', model: 'open-large' }),
};

// Speech-to-speech instead: pass { greeting, realtime: myRealtimeModel } (see RealtimeVoiceModel).

export default function App() {
  return (
    <ScreenContextProvider assistant={assistant} glow={{ thickness: 3, cornerRadius: 44 }}>
      <YourNavigation />
      <AssistantButton />
    </ScreenContextProvider>
  );
}

// Or trigger it from any button of your own:
function HelpButton() {
  const { state, toggle } = useAssistant();
  return <Button title={state === 'idle' ? 'Ask' : 'Stop'} onPress={toggle} />;
}

declare function YourNavigation(): ReactElement;
export { HelpButton };

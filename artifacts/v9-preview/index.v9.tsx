import React from 'react';
import { registerRootComponent } from 'expo';
import { SafeAreaProvider } from 'react-native-safe-area-context';

import { PreviewRoot } from './artifacts/v9-preview/PreviewRoot';

function Root() {
  return React.createElement(
    SafeAreaProvider,
    null,
    React.createElement(PreviewRoot)
  );
}

registerRootComponent(Root);

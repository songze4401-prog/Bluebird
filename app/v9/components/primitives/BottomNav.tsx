import React, { useEffect, useState } from 'react';
import { Animated, Platform, Pressable, StyleSheet } from 'react-native';

import { V9Icon } from '../../assets/icons';
import { V9_NAV_ITEMS } from '../../navigation';
import { V9_DURATIONS, V9_RADII } from '../../theme';
import { useV9 } from '../../V9Provider';

export function V9BottomNav() {
  const { view, setView, keyboardOpen, overlayOpen } = useV9();
  const hidden = keyboardOpen || overlayOpen;
  const [progress] = useState(() => new Animated.Value(1));

  useEffect(() => {
    Animated.timing(progress, {
      toValue: hidden ? 0 : 1,
      duration: hidden ? V9_DURATIONS.navHide : V9_DURATIONS.slide,
      useNativeDriver: Platform.OS !== 'web',
    }).start();
  }, [hidden, progress]);

  return (
    <Animated.View
      testID="v9-bottom-nav"
      accessibilityLabel="主导航"
      accessibilityElementsHidden={hidden}
      aria-hidden={hidden}
      importantForAccessibility={hidden ? 'no-hide-descendants' : 'auto'}
      pointerEvents={hidden ? 'none' : 'auto'}
      style={[
        styles.nav,
        {
          opacity: progress,
          transform: [
            {
              translateY: progress.interpolate({
                inputRange: [0, 1],
                outputRange: [24, 0],
              }),
            },
          ],
        },
      ]}
    >
      {V9_NAV_ITEMS.map((item) => {
        const active = item.id === view;
        return (
          <Pressable
            key={item.id}
            testID={`v9-nav-${item.id}`}
            accessibilityRole="button"
            accessibilityLabel={item.label}
            accessibilityState={{ selected: active }}
            onPress={() => setView(item.id)}
            style={[styles.button, active && styles.activeButton]}
          >
            <V9Icon
              name={item.icon}
              size={23}
              strokeWidth={1.9}
              color={active ? '#000000' : '#151715'}
            />
          </Pressable>
        );
      })}
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  nav: {
    position: 'absolute',
    left: 18,
    right: 18,
    height: 49,
    zIndex: 6,
    flexDirection: 'row',
    alignItems: 'center',
    gap: 2,
    padding: 6,
    borderRadius: V9_RADII.pill,
    backgroundColor: '#ffffff',
    shadowColor: '#151715',
    shadowOpacity: 0.08,
    shadowRadius: 34,
    shadowOffset: { width: 0, height: 14 },
    elevation: 12,
  },
  button: {
    flex: 1,
    height: 37,
    alignItems: 'center',
    justifyContent: 'center',
    borderRadius: V9_RADII.pill,
  },
  activeButton: {
    backgroundColor: '#ececeb',
  },
});

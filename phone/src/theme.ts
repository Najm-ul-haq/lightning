import { useColorScheme } from 'react-native'

export const themes = {
  light: {
    background: '#eff1f5', surface: '#e6e9ef', surfaceRaised: '#dce0e8', track: '#ccd0da',
    text: '#4c4f69', textSecondary: '#5c5f77', textMuted: '#6c6f85', border: '#ccd0da',
    phone: '#6c5ac4', phoneTint: '#f3f0fc', phoneBorder: '#d4ccf7', phoneText: '#514299',
    success: '#059669', successTint: '#ecfdf5', warning: '#b45309', warningTint: '#fffbeb',
    danger: '#d20f39', dangerTint: '#fff1f2', white: '#ffffff',
  },
  dark: {
    background: '#181825', surface: '#1e1e2e', surfaceRaised: '#313244', track: '#313244',
    text: '#cdd6f4', textSecondary: '#a6adc8', textMuted: '#9399b2', border: '#45475a',
    phone: '#9c8fd6', phoneTint: '#2b2540', phoneBorder: '#473e6b', phoneText: '#beb5ec',
    success: '#34d399', successTint: '#102b25', warning: '#fbbf24', warningTint: '#33291a',
    danger: '#f38ba8', dangerTint: '#3a1f2a', white: '#ffffff',
  },
} as const

export type PhoneTheme = { [Key in keyof typeof themes.light]: string }
export function usePhoneTheme(): PhoneTheme {
  return themes[useColorScheme() === 'dark' ? 'dark' : 'light']
}

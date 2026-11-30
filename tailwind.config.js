/** @type {import('tailwindcss').Config} */
// Force rebuild
export default {
	darkMode: ["class", "class"],
	content: [
		"./index.html",
		"./src/**/*.{js,ts,jsx,tsx,mdx}",
		"./app/**/*.{js,ts,jsx,tsx,mdx}",
	],
	theme: {
    	extend: {
    		colors: {
    			'custom-orange': '#FF6600',
    			'custom-cream': '#1A1A1A',
    			'custom-bg': '#000000',
    			'custom-White': '#FFFFFF',
    			'bg-main': 'var(--color-bg-main)',
    			'text-main': 'var(--color-text-main)',
    			'text-dim': 'var(--color-text-dim)',
    			'accent-orange': 'var(--color-accent-orange)',
    			'accent-peach': 'var(--color-accent-peach)',
    			'accent-lavender': 'var(--color-accent-lavender)',
    			'accent-sky': 'var(--color-accent-sky)',
    			'accent-mint': 'var(--color-accent-mint)',
    			'orange-brand': {
    				'50': '#fff7ed',
    				'100': '#ffedd5',
    				'200': '#fed7aa',
    				'300': '#fdba74',
    				'400': '#fb923c',
    				'500': '#f97316',
    				'600': '#ea580c',
    				'700': '#c2410c',
    				'800': '#9a3412',
    				'900': '#7c2d12',
    				'950': '#431407'
    			},
    			'gray-brand': {
    				'50': '#f8fafc',
    				'100': '#f1f5f9',
    				'200': '#e2e8f0',
    				'300': '#cbd5e1',
    				'400': '#94a3b8',
    				'500': '#64748b',
    				'600': '#475569',
    				'700': '#334155',
    				'800': '#1e293b',
    				'900': '#0f172a',
    				'950': '#000000ff'
    			},
    			background: 'hsl(var(--background) / <alpha-value>)',
    			foreground: 'hsl(var(--foreground) / <alpha-value>)',
    			card: {
    				DEFAULT: 'hsl(var(--card) / <alpha-value>)',
    				foreground: 'hsl(var(--card-foreground) / <alpha-value>)'
    			},
    			popover: {
    				DEFAULT: 'hsl(var(--popover) / <alpha-value>)',
    				foreground: 'hsl(var(--popover-foreground) / <alpha-value>)'
    			},
    			primary: {
    				DEFAULT: 'hsl(var(--primary) / <alpha-value>)',
    				foreground: 'hsl(var(--primary-foreground) / <alpha-value>)'
    			},
    			secondary: {
    				DEFAULT: 'hsl(var(--secondary) / <alpha-value>)',
    				foreground: 'hsl(var(--secondary-foreground) / <alpha-value>)'
    			},
    			muted: {
    				DEFAULT: 'hsl(var(--muted) / <alpha-value>)',
    				foreground: 'hsl(var(--muted-foreground) / <alpha-value>)'
    			},
    			accent: {
    				DEFAULT: 'hsl(var(--accent) / <alpha-value>)',
    				foreground: 'hsl(var(--accent-foreground) / <alpha-value>)'
    			},
    			destructive: {
    				DEFAULT: 'hsl(var(--destructive) / <alpha-value>)',
    				foreground: 'hsl(var(--destructive-foreground) / <alpha-value>)'
    			},
    			border: 'hsl(var(--border) / <alpha-value>)',
    			input: 'hsl(var(--input) / <alpha-value>)',
    			ring: 'hsl(var(--ring) / <alpha-value>)',
    			chart: {
    				'1': 'hsl(var(--chart-1) / <alpha-value>)',
    				'2': 'hsl(var(--chart-2) / <alpha-value>)',
    				'3': 'hsl(var(--chart-3) / <alpha-value>)',
    				'4': 'hsl(var(--chart-4) / <alpha-value>)',
    				'5': 'hsl(var(--chart-5) / <alpha-value>)'
    			},
    			'vintage-plum': '#1E1220',
    			'vintage-lavender': '#9F8CB0',
    			'vintage-gold': '#D4AF37',
    			'vintage-sepia': '#2a2420',
    			'vintage-cream': '#EAE5D9',
    			'vintage-dark-purple': '#0D0810',
    			sidebar: {
    				DEFAULT: 'hsl(var(--sidebar-background) / <alpha-value>)',
    				foreground: 'hsl(var(--sidebar-foreground) / <alpha-value>)',
    				primary: 'hsl(var(--sidebar-primary) / <alpha-value>)',
    				'primary-foreground': 'hsl(var(--sidebar-primary-foreground) / <alpha-value>)',
    				accent: 'hsl(var(--sidebar-accent) / <alpha-value>)',
    				'accent-foreground': 'hsl(var(--sidebar-accent-foreground) / <alpha-value>)',
    				border: 'hsl(var(--sidebar-border) / <alpha-value>)',
    				ring: 'hsl(var(--sidebar-ring) / <alpha-value>)'
    			}
    		},
    		backgroundImage: {
    			'orange-gradient': 'linear-gradient(135deg, #f97316 0%, #ea580c 50%, #c2410c 100%)',
    			'dark-gradient': 'linear-gradient(135deg, #0f172a 0%, #1e293b 50%, #334155 100%)'
    		},
    		animation: {
    			'pulse-orange': 'pulse 2s cubic-bezier(0.4, 0, 0.6, 1) infinite',
    			'bounce-orange': 'bounce 1s infinite',
    			'reel-spin': 'reel-spin 20s linear infinite',
    			flicker: 'flicker 3s linear infinite'
    		},
    		keyframes: {
    			'reel-spin': {
    				'0%': {
    					transform: 'rotate(0deg)'
    				},
    				'100%': {
    					transform: 'rotate(360deg)'
    				}
    			},
    			flicker: {
    				'0%, 100%': {
    					opacity: '1'
    				},
    				'50%': {
    					opacity: '0.95'
    				},
    				'52%': {
    					opacity: '0.9'
    				},
    				'54%': {
    					opacity: '0.95'
    				},
    				'56%': {
    					opacity: '1'
    				}
    			}
    		},
    		borderRadius: {
    			lg: 'var(--radius)',
    			md: 'calc(var(--radius) - 2px)',
    			sm: 'calc(var(--radius) - 4px)'
    		},
    		fontFamily: {
    			sans: [
    				'var(--font-ubuntu)',
    				'ui-sans-serif',
    				'system-ui',
    				'sans-serif'
    			],
    			serif: [
    				'ui-serif',
    				'Georgia',
    				'serif'
    			],
    			cursive: [
    				'Dancing Script',
    				'cursive'
    			]
    		}
    	},
    	keyframes: {
    		shimmer: {
    			'0%': {
    				backgroundPosition: '200% 50%'
    			},
    			'100%': {
    				backgroundPosition: '-200% 50%'
    			}
    		}
    	}
    },
	plugins: [require("tailwindcss-animate"), require("@tailwindcss/typography")],
}

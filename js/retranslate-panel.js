/**
 * Polylang Re-translate Panel for Block Editor.
 *
 * Adds a "Re-translate" panel to the Document Settings sidebar that allows
 * users to re-translate existing translations using DeepL.
 *
 * @package WP_Syntex\Polylang_Retranslate
 * @since 1.0.0
 */

( function() {
	'use strict';

	var registerPlugin = wp.plugins.registerPlugin;
	var PluginDocumentSettingPanel = wp.editPost.PluginDocumentSettingPanel;
	var el = wp.element.createElement;
	var useState = wp.element.useState;
	var Button = wp.components.Button;
	var Spinner = wp.components.Spinner;
	var useSelect = wp.data.useSelect;
	var useDispatch = wp.data.useDispatch;
	var apiFetch = wp.apiFetch;
	var decodeEntities = wp.htmlEntities.decodeEntities;
	var __ = wp.i18n.__;
	var sprintf = wp.i18n.sprintf;

	// Get default language from PHP (pll_default_language()).
	var defaultLanguage = window.pllRetranslateSettings?.defaultLanguage || '';

	// Language names keyed by slug, from PHP (pll_languages_list()).
	var languages = window.pllRetranslateSettings?.languages || {};

	/**
	 * Helper function to create a delay.
	 *
	 * @param {number} ms Milliseconds to delay.
	 * @return {Promise} Promise that resolves after the delay.
	 */
	function delay( ms ) {
		return new Promise( function( resolve ) {
			setTimeout( resolve, ms );
		} );
	}

	/**
	 * Collects the post IDs of a post's existing translations.
	 *
	 * Reads whichever Polylang Pro REST field is available and always excludes
	 * the current post's own language.
	 *
	 * @since 1.1.2
	 *
	 * @param {Object} editorData Data read from the editor store.
	 * @return {number[]} Post IDs, empty when there are no translations.
	 */
	function collectTranslationIds( editorData ) {
		var ids = [];

		if ( editorData.translationsTable ) {
			Object.keys( editorData.translationsTable ).forEach( function( slug ) {
				var data = editorData.translationsTable[ slug ];

				if ( slug !== editorData.currentLang && data && data.translated_post && data.translated_post.id ) {
					ids.push( data.translated_post.id );
				}
			} );

			return ids;
		}

		if ( editorData.translations ) {
			Object.keys( editorData.translations ).forEach( function( slug ) {
				var id = editorData.translations[ slug ];

				if ( slug !== editorData.currentLang && id ) {
					ids.push( id );
				}
			} );
		}

		return ids;
	}

	/**
	 * Resolves the language slug a translation post ID belongs to.
	 *
	 * @since 1.1.2
	 *
	 * @param {Object} editorData Data read from the editor store.
	 * @param {number} id         Translation post ID.
	 * @return {string} Language slug, empty when unknown.
	 */
	function slugForTranslationId( editorData, id ) {
		var translations = editorData.translations || {};

		return Object.keys( translations ).filter( function( slug ) {
			return translations[ slug ] === id;
		} )[ 0 ] || '';
	}

	/**
	 * Display name for a language slug.
	 *
	 * Falls back to the upper-cased slug when the site's language list is
	 * unavailable, so a row is never rendered without a label.
	 *
	 * @since 1.1.2
	 *
	 * @param {string} slug Language slug.
	 * @return {string} Language name.
	 */
	function languageName( slug ) {
		return languages[ slug ] || slug.toUpperCase();
	}

	/**
	 * Re-translate Panel Component.
	 *
	 * Displays a list of existing translations with re-translate buttons.
	 * Only shown when editing a post in the default language.
	 *
	 * @since 1.0.0
	 *
	 * @return {Object|null} React element or null if panel should not be shown.
	 */
	function RetranslatePanel() {
		// Get post data from the editor store.
		//
		// Polylang Pro exposes its translation data under two different REST
		// fields depending on the version:
		//
		//   - up to 3.7: `translations_table`, a rich map keyed by language
		//     slug, each entry carrying `lang` and `translated_post`.
		//   - 3.8+:      `translations`, a flat map of { langSlug: postId }.
		//
		// Both are read here so the panel works on either. See issue #1.
		var editorData = useSelect( function( select ) {
			var editor = select( 'core/editor' );
			return {
				postId: editor.getCurrentPostId(),
				postType: editor.getCurrentPostType(),
				currentLang: editor.getEditedPostAttribute( 'lang' ),
				translationsTable: editor.getEditedPostAttribute( 'translations_table' ),
				translations: editor.getEditedPostAttribute( 'translations' )
			};
		}, [] );

		var postId = editorData.postId;
		var currentLang = editorData.currentLang;
		var translationsTable = editorData.translationsTable;

		// Post IDs of the existing translations, excluding the current post.
		var translationIds = collectTranslationIds( editorData );

		// The flat `translations` map carries IDs only, so titles are read from
		// the core entity store. Resolves asynchronously; until it does, the
		// rows fall back to the "(no title)" placeholder.
		var translationTitles = useSelect( function( select ) {
			var core = select( 'core' );
			var titles = {};

			if ( ! editorData.postType ) {
				return titles;
			}

			translationIds.forEach( function( id ) {
				var record = core.getEntityRecord( 'postType', editorData.postType, id );

				if ( record && record.title ) {
					// `rendered` carries HTML entities (e.g. &#8211;), which
					// would otherwise show up literally in the panel.
					titles[ id ] = decodeEntities( record.title.rendered || record.title.raw || '' );
				}
			} );

			return titles;
		}, [ editorData.postType, translationIds.join( ',' ) ] );

		// Get notice dispatcher.
		var notices = useDispatch( 'core/notices' );

		// State for tracking translation status per language.
		// { [langSlug]: 'idle' | 'loading' | 'success' | 'error' }
		var stateHook = useState( {} );
		var states = stateHook[ 0 ];
		var setStates = stateHook[ 1 ];

		// State for tracking "translate all" progress.
		// null = idle, { current: 1, total: 3 } = in progress
		var allProgressHook = useState( null );
		var allProgress = allProgressHook[ 0 ];
		var setAllProgress = allProgressHook[ 1 ];

		// Only show panel for posts in the default language.
		if ( ! currentLang || currentLang !== defaultLanguage ) {
			return null;
		}

		// Filter to only languages that have existing translations.
		var existingTranslations = [];
		if ( translationsTable ) {
			// Polylang Pro <= 3.7.
			Object.keys( translationsTable ).forEach( function( slug ) {
				var data = translationsTable[ slug ];
				// Skip the current post's language.
				if ( slug === currentLang ) {
					return;
				}
				// Only include if there's an existing translated post.
				if ( data.translated_post && data.translated_post.id ) {
					existingTranslations.push( {
						slug: slug,
						lang: data.lang,
						postId: data.translated_post.id,
						title: data.translated_post.title
					} );
				}
			} );
		} else {
			// Polylang Pro 3.8+.
			translationIds.forEach( function( id ) {
				var slug = slugForTranslationId( editorData, id );

				existingTranslations.push( {
					slug: slug,
					lang: { name: languageName( slug ) },
					postId: id,
					title: translationTitles[ id ] || ''
				} );
			} );
		}

		// Don't show panel if there are no existing translations.
		if ( existingTranslations.length === 0 ) {
			return null;
		}

		/**
		 * Handles the re-translate button click for a single language.
		 *
		 * @since 1.0.0
		 *
		 * @param {string} langSlug The target language slug.
		 * @return {void}
		 */
		function handleRetranslate( langSlug ) {
			// Confirm before overwriting.
			var confirmMessage = __(
				'Re-translate this translation? This will overwrite the current translation content.',
				'polylang-retranslate'
			);

			if ( ! window.confirm( confirmMessage ) ) { // phpcs:ignore WordPress.JS.AlertDialogs.Confirm
				return;
			}

			translateSingleLanguage( langSlug );
		}

		/**
		 * Translates a single language without confirmation.
		 *
		 * @since 1.1.0
		 *
		 * @param {string} langSlug The target language slug.
		 * @return {Promise} Promise that resolves when translation is complete.
		 */
		function translateSingleLanguage( langSlug ) {
			// Set loading state.
			setStates( function( prevStates ) {
				var newStates = Object.assign( {}, prevStates );
				newStates[ langSlug ] = 'loading';
				return newStates;
			} );

			// Make API request.
			return apiFetch( {
				path: '/pll-retranslate/v1/translate',
				method: 'POST',
				data: {
					source_post_id: postId,
					target_language: langSlug
				}
			} ).then( function( response ) {
				// Success.
				setStates( function( prevStates ) {
					var newStates = Object.assign( {}, prevStates );
					newStates[ langSlug ] = 'success';
					return newStates;
				} );

				notices.createSuccessNotice(
					/* translators: %s: post title */
					__( 'Translation updated: ', 'polylang-retranslate' ) + response.post_title,
					{ type: 'snackbar' }
				);

				return true;
			} ).catch( function( error ) {
				// Error.
				setStates( function( prevStates ) {
					var newStates = Object.assign( {}, prevStates );
					newStates[ langSlug ] = 'error';
					return newStates;
				} );

				notices.createErrorNotice(
					/* translators: %s: error message */
					__( 'Translation failed: ', 'polylang-retranslate' ) + ( error.message || __( 'Unknown error', 'polylang-retranslate' ) ),
					{ type: 'snackbar' }
				);

				return false;
			} );
		}

		/**
		 * Handles the "Re-translate All" button click.
		 *
		 * @since 1.1.0
		 *
		 * @return {void}
		 */
		function handleRetranslateAll() {
			// Confirm before overwriting all.
			var confirmMessage = sprintf(
				/* translators: %d: number of translations */
				__( 'Re-translate all %d translations? This will overwrite all existing translation content.', 'polylang-retranslate' ),
				existingTranslations.length
			);

			if ( ! window.confirm( confirmMessage ) ) { // phpcs:ignore WordPress.JS.AlertDialogs.Confirm
				return;
			}

			// Start sequential translation with delay.
			( async function() {
				var total = existingTranslations.length;

				for ( var i = 0; i < total; i++ ) {
					var tr = existingTranslations[ i ];

					// Update progress.
					setAllProgress( { current: i + 1, total: total } );

					// Translate this language.
					await translateSingleLanguage( tr.slug );

					// Wait 1 second before next (except for last one).
					if ( i < total - 1 ) {
						await delay( 1000 );
					}
				}

				// Done - clear progress.
				setAllProgress( null );

				notices.createSuccessNotice(
					__( 'All translations updated!', 'polylang-retranslate' ),
					{ type: 'snackbar' }
				);
			} )();
		}

		// Check if any translation is currently loading.
		var isAnyLoading = Object.keys( states ).some( function( key ) {
			return states[ key ] === 'loading';
		} );

		// Render the panel.
		return el(
			PluginDocumentSettingPanel,
			{
				name: 'pll-retranslate',
				title: __( 'Re-translate', 'polylang-retranslate' ),
				icon: 'translation'
			},
			el(
				'p',
				{
					style: {
						fontSize: '12px',
						color: '#757575',
						marginTop: 0,
						marginBottom: '12px'
					}
				},
				__( 'Re-translate existing translations using DeepL.', 'polylang-retranslate' )
			),
			// "Re-translate All" button.
			el(
				'div',
				{
					style: {
						marginBottom: '12px'
					}
				},
				allProgress
					? el(
						'div',
						{
							style: {
								display: 'flex',
								alignItems: 'center',
								gap: '8px'
							}
						},
						el( Spinner ),
						el(
							'span',
							null,
							sprintf(
								/* translators: %1$d: current number, %2$d: total number */
								__( 'Translating %1$d / %2$d...', 'polylang-retranslate' ),
								allProgress.current,
								allProgress.total
							)
						)
					)
					: el(
						Button,
						{
							variant: 'primary',
							onClick: handleRetranslateAll,
							disabled: isAnyLoading,
							style: { width: '100%', justifyContent: 'center' }
						},
						__( 'Re-translate All', 'polylang-retranslate' )
					)
			),
			// Individual language buttons.
			existingTranslations.map( function( tr ) {
				var state = states[ tr.slug ] || 'idle';
				var buttonLabel = __( 'Re-translate', 'polylang-retranslate' );

				if ( state === 'success' ) {
					buttonLabel = '✓ ' + __( 'Done', 'polylang-retranslate' );
				} else if ( state === 'error' ) {
					buttonLabel = __( 'Retry', 'polylang-retranslate' );
				}

				return el(
					'div',
					{
						key: tr.slug,
						style: {
							display: 'flex',
							alignItems: 'center',
							justifyContent: 'space-between',
							marginBottom: '8px',
							padding: '8px',
							backgroundColor: '#f6f7f7',
							borderRadius: '2px'
						}
					},
					el(
						'div',
						{
							style: {
								flex: 1,
								marginRight: '8px',
								overflow: 'hidden'
							}
						},
						el(
							'div',
							{
								style: {
									display: 'flex',
									alignItems: 'center',
									gap: '4px',
									marginBottom: '2px'
								}
							},
							el(
								'strong',
								null,
								tr.lang.name
							),
							el(
								'a',
								{
									href: '/wp-admin/post.php?post=' + tr.postId + '&action=edit',
									target: '_blank',
									rel: 'noopener noreferrer',
									title: __( 'Edit translation', 'polylang-retranslate' ),
									style: {
										color: '#0073aa',
										textDecoration: 'none',
										display: 'inline-flex',
										alignItems: 'center'
									}
								},
								el(
									'svg',
									{
										width: '12',
										height: '12',
										viewBox: '0 0 24 24',
										fill: 'none',
										stroke: 'currentColor',
										strokeWidth: '2',
										strokeLinecap: 'round',
										strokeLinejoin: 'round'
									},
									el( 'path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' } ),
									el( 'polyline', { points: '15 3 21 3 21 9' } ),
									el( 'line', { x1: '10', y1: '14', x2: '21', y2: '3' } )
								)
							)
						),
						el(
							'span',
							{
								style: {
									fontSize: '12px',
									color: '#757575',
									display: 'block',
									overflow: 'hidden',
									textOverflow: 'ellipsis',
									whiteSpace: 'nowrap'
								}
							},
							tr.title || __( '(no title)', 'polylang-retranslate' )
						)
					),
					state === 'loading'
						? el( Spinner )
						: el(
							Button,
							{
								variant: state === 'success' ? 'tertiary' : 'secondary',
								isSmall: true,
								onClick: function() {
									handleRetranslate( tr.slug );
								},
								disabled: isAnyLoading || allProgress !== null
							},
							buttonLabel
						)
				);
			} )
		);
	}

	// Register the plugin.
	registerPlugin( 'pll-retranslate', {
		render: RetranslatePanel,
		icon: 'translation'
	} );
} )();
